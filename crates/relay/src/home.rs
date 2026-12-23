use futures_util::lock::Mutex;
use relay_protocol::organization::Organization;
use worker::{DurableObject, Env, Error, Request, Response, Result, State, durable_object};

use crate::{
    clerk::{Clerk, Member},
    socket::now,
};

/// Finds the organization of one person, and makes one if they have none.
///
/// There is one object for each person, so that someone who signs in on two devices at once does
/// not get two organizations. It stores nothing.
#[durable_object]
pub struct Home {
    clerk: Option<Clerk>,
    /// The organization we made last, and when. Clerk may not list it right away.
    made: Mutex<Option<(Organization, u64)>>,
}

/// How long to believe in an organization that Clerk does not list, in milliseconds.
const NOT_LISTED_YET: u64 = 60_000;

impl DurableObject for Home {
    fn new(_state: State, env: Env) -> Self {
        Self {
            clerk: Clerk::from_env(&env),
            made: Mutex::new(None),
        }
    }

    /// The path is the person's ID. Answers with a [`Member`].
    async fn fetch(&self, request: Request) -> Result<Response> {
        let path = request.path();
        match self.member(path.trim_start_matches('/')).await {
            Ok(member) => Response::from_json(&member),
            // What went wrong is in the log already.
            Err(_) => Response::error("Clerk did not help", 502),
        }
    }
}

impl Home {
    async fn member(&self, person: &str) -> Result<Member> {
        let clerk = self.clerk.as_ref().ok_or(Error::BindingError(
            "the relay is not set up for signing in".to_owned(),
        ))?;
        // Held until we have an answer, so that the next device waits for it.
        let mut made = self.made.lock().await;
        Ok(match (clerk.membership(person).await?, &*made) {
            (Some(member), _) => member,
            (None, Some((organization, at))) if now().saturating_sub(*at) < NOT_LISTED_YET => {
                Member {
                    organization: organization.clone(),
                    person: clerk.person(person).await?,
                }
            }
            (None, _) => {
                let member = clerk.create_organization(person).await?;
                *made = Some((member.organization.clone(), now()));
                member
            }
        })
    }
}
