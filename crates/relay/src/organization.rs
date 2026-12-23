use relay_protocol::{
    CloseReason, MAX_PAYLOAD, MAX_QUEUED, PING, PONG,
    organization::{
        Change, Key, MAX_SETTINGS, MAX_VALUE, Refusal, SETTING_OVERHEAD, Settings, Update,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use worker::{
    DurableObject, Env, Request, Response, Result, SqlStorage, SqlStorageValue, State, WebSocket,
    WebSocketIncomingMessage, WebSocketPair, durable_object,
    worker_sys::WebSocketRequestResponsePair,
};

use crate::{
    clerk::Member,
    socket::{close, is_silent, now, queued},
};

/// Keeps the settings of one organization and tells every device about changes.
///
/// All it knows is in its database and in the [`Link`] attached to each socket, so Cloudflare can
/// put it to sleep between changes, with the sockets open.
#[durable_object]
pub struct Organization {
    state: State,
    sql: SqlStorage,
}

/// A device that is connected. Times are in milliseconds since 1970.
#[derive(Serialize, Deserialize)]
struct Link {
    person: String,
    device: String,
    since: u64,
    /// When its sign-in has to be checked again.
    until: u64,
}

/// What the Worker found out about someone who connects.
#[derive(Serialize, Deserialize)]
pub struct Arrival {
    pub member: Member,
    pub device: String,
    /// See [`Link::until`].
    pub until: u64,
}

/// How many devices can be connected, and how many of one person.
const MAX_DEVICES: usize = 1024;
const MAX_DEVICES_EACH: usize = 32;
/// How many devices we remember the last change of.
const MAX_KNOWN_DEVICES: i32 = 4096;
/// The largest number of a change that JavaScript, and so Cloudflare, can count to.
const MAX_NUMBER: u64 = (1 << 53) - 1;

impl Arrival {
    /// The address to ask the object at. It carries everything, since a header could not hold the
    /// names of people.
    pub fn url(&self) -> Result<String> {
        let query = [("arrival", serde_json::to_string(self)?)];
        Ok(worker::Url::parse_with_params("https://organization/", &query)?.into())
    }

    fn from_request(request: &Request) -> Result<Self> {
        let url = request.url()?;
        let arrival = url.query_pairs().find(|(name, _)| name == "arrival");
        let (_, arrival) = arrival.unwrap_or_default();
        Ok(serde_json::from_str(&arrival)?)
    }
}

impl DurableObject for Organization {
    fn new(state: State, _env: Env) -> Self {
        // Answered by Cloudflare without waking us up.
        if let Ok(ping) = WebSocketRequestResponsePair::new(PING, PONG) {
            state.set_websocket_auto_response(&ping);
        }
        let sql = state.storage().sql();
        Self { state, sql }
    }

    /// Takes in a device. Only the Worker can call this, and it has checked who it is.
    async fn fetch(&self, request: Request) -> Result<Response> {
        let Arrival {
            member: Member {
                person,
                organization,
            },
            device,
            until,
        } = Arrival::from_request(&request)?;
        self.prepare()?;
        self.sweep();
        let device = format!("{}/{device}", person.id);
        for before in self.state.get_websockets_with_tag(&device) {
            // What it still sends does not count, or the device would not hear that we have it.
            end(&before, CloseReason::Replaced);
        }
        let pair = WebSocketPair::new()?;
        let of_person = self.state.get_websockets_with_tag(&person.id);
        if self.state.get_websockets().len() >= MAX_DEVICES || of_person.len() >= MAX_DEVICES_EACH {
            return Response::error("Too many devices are connected", 429);
        }
        let tags = [person.id.as_str().into(), device.as_str().into()];
        let state = self.state.as_raw();
        // The function in the `worker` crate panics if this fails.
        state.accept_websocket_with_tags(pair.server.as_ref(), tags.into_iter().collect())?;
        pair.server.serialize_attachment(&Link {
            person: person.id.clone(),
            device: device.clone(),
            since: now(),
            until,
        })?;
        send(
            &pair.server,
            &Update::Welcome {
                organization,
                person,
                settings: self.settings()?,
                applied: self.applied(&device)?,
            },
        );
        Response::from_websocket(pair.client)
    }

    async fn websocket_message(
        &self,
        socket: WebSocket,
        message: WebSocketIncomingMessage,
    ) -> Result<()> {
        let Some(link) = link(&socket).filter(|link| now() < link.until) else {
            end(&socket, CloseReason::Expired);
            return Ok(());
        };
        if let WebSocketIncomingMessage::String(text) = &message
            && text.len() > MAX_PAYLOAD
        {
            end(&socket, CloseReason::TooLarge);
            return Ok(());
        }
        let change = match message {
            WebSocketIncomingMessage::String(text) => serde_json::from_str::<Change>(&text).ok(),
            WebSocketIncomingMessage::Binary(_) => None,
        };
        match change.filter(|change| change.number <= MAX_NUMBER) {
            Some(change) => self.change(&socket, &link, change),
            None => {
                end(&socket, CloseReason::Malformed);
                Ok(())
            }
        }
    }

    async fn websocket_close(
        &self,
        socket: WebSocket,
        code: usize,
        reason: String,
        _was_clean: bool,
    ) -> Result<()> {
        // Without an answer the other side would wait for it. Fails if there was no goodbye.
        let _ = socket.close(u16::try_from(code).ok(), Some(reason));
        Ok(())
    }

    async fn websocket_error(&self, _socket: WebSocket, _error: worker::Error) -> Result<()> {
        Ok(())
    }
}

impl Organization {
    fn prepare(&self) -> Result<()> {
        self.sql.exec(
            "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)
                WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS devices (
                id TEXT PRIMARY KEY, applied INTEGER NOT NULL, seen INTEGER NOT NULL
            ) WITHOUT ROWID;",
            None,
        )?;
        self.sql.exec(
            "DELETE FROM devices WHERE id IN
                (SELECT id FROM devices ORDER BY seen DESC LIMIT -1 OFFSET ?)",
            vec![MAX_KNOWN_DEVICES.into()],
        )?;
        Ok(())
    }

    /// Everything here happens at once: either all of it is stored or nothing, and only then do
    /// the messages leave.
    fn change(&self, socket: &WebSocket, link: &Link, change: Change) -> Result<()> {
        let Change { number, key, value } = change;
        if number <= self.applied(&link.device)? {
            // Sent again after a lost connection. The welcome said that we have it.
            return Ok(());
        }
        let refusal = self.refusal(link, &key, value.as_ref())?;
        if refusal.is_none() {
            self.store(&key, value.as_ref())?;
        }
        self.sql.exec(
            "INSERT INTO devices VALUES (?, ?, ?)
                ON CONFLICT (id) DO UPDATE SET applied = excluded.applied, seen = excluded.seen",
            vec![
                link.device.clone().into(),
                SqlStorageValue::Integer(number as i64),
                (now() as i64).into(),
            ],
        )?;
        if let Some(reason) = refusal {
            send(socket, &Update::Refused { number, reason });
            return Ok(());
        }
        let changed = |number| Update::Changed {
            key: key.clone(),
            value: value.clone(),
            number,
        };
        for other in self.state.get_websockets() {
            match self::link(&other) {
                Some(other_link) if other_link.device == link.device => {}
                Some(other_link) if now() < other_link.until => send(&other, &changed(None)),
                // It gets the change when it is back.
                _ => end(&other, CloseReason::Expired),
            }
        }
        send(socket, &changed(Some(number)));
        Ok(())
    }

    fn refusal(&self, link: &Link, key: &Key, value: Option<&Value>) -> Result<Option<Refusal>> {
        if key.owner().is_some_and(|owner| owner != link.person) {
            return Ok(Some(Refusal::NotYours));
        }
        let Some(value) = value else {
            return Ok(None);
        };
        #[derive(Deserialize)]
        struct Row {
            size: usize,
        }
        let size = value.to_string().len();
        let others: Row = self
            .sql
            .exec(
                "SELECT COALESCE(SUM(OCTET_LENGTH(key) + OCTET_LENGTH(value) + ?), 0) AS size
                    FROM settings WHERE key != ?",
                vec![(SETTING_OVERHEAD as i32).into(), key.to_string().into()],
            )?
            .one()?;
        let all = others.size + key.as_str().len() + size + SETTING_OVERHEAD;
        Ok((size > MAX_VALUE || all > MAX_SETTINGS).then_some(Refusal::TooLarge))
    }

    fn store(&self, key: &Key, value: Option<&Value>) -> Result<()> {
        let key = key.to_string().into();
        match value {
            Some(value) => self.sql.exec(
                "INSERT INTO settings VALUES (?, ?)
                    ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                vec![key, value.to_string().into()],
            )?,
            None => self
                .sql
                .exec("DELETE FROM settings WHERE key = ?", vec![key])?,
        };
        Ok(())
    }

    fn settings(&self) -> Result<Settings> {
        #[derive(Deserialize)]
        struct Row {
            key: Key,
            value: String,
        }
        let rows = self.sql.exec("SELECT key, value FROM settings", None)?;
        let settings = rows.to_array::<Row>()?.into_iter();
        settings
            .map(|Row { key, value }| Ok((key, serde_json::from_str(&value)?)))
            .collect()
    }

    /// The last change we dealt with from a device.
    fn applied(&self, device: &str) -> Result<u64> {
        #[derive(Deserialize)]
        struct Row {
            applied: u64,
        }
        let query = "SELECT applied FROM devices WHERE id = ?";
        let rows = self.sql.exec(query, vec![device.into()])?;
        let rows = rows.to_array::<Row>()?;
        Ok(rows.first().map_or(0, |row| row.applied))
    }

    /// Lets go of devices that ran out of time or lost their network without saying goodbye.
    fn sweep(&self) {
        for socket in self.state.get_websockets() {
            match link(&socket) {
                Some(link) if now() < link.until => {
                    if is_silent(&self.state, &socket, link.since) {
                        end(&socket, CloseReason::Silent);
                    }
                }
                _ => end(&socket, CloseReason::Expired),
            }
        }
    }
}

fn link(socket: &WebSocket) -> Option<Link> {
    socket.deserialize_attachment().ok().flatten()
}

fn end(socket: &WebSocket, reason: CloseReason) {
    let _ = socket.serialize_attachment(None::<Link>);
    close(socket, reason);
}

fn send(socket: &WebSocket, update: &Update) {
    if queued(socket) > MAX_QUEUED {
        end(socket, CloseReason::TooFast);
    } else if let Ok(text) = serde_json::to_string(update) {
        // Fails only if the device is gone. It gets everything again when it is back.
        let _ = socket.send_with_str(text);
    }
}
