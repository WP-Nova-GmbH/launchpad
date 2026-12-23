---
version: alpha
name: Launchpad
description: A light, quiet product look. Almost no colour, so the colour that is there means something.
colors:
  light:
    primary: "#1B1C21"
    on-primary: "#FFFFFF"
    surface: "#FFFFFF"
    sidebar: "#F6F6F8"
    raised: "#FFFFFF"
    sunk: "#F3F3F6"
    text: "#17181C"
    text-soft: "#585C65"
    text-faint: "#696D76"
    line: "rgba(20, 22, 30, 0.08)"
    line-strong: "rgba(20, 22, 30, 0.15)"
    hover: "rgba(20, 22, 30, 0.035)"
    selected: "rgba(20, 22, 30, 0.065)"
    track: "rgba(20, 22, 30, 0.14)"
    veil: "rgba(28, 30, 38, 0.30)"
    needs-you: "#E8871E"
    needs-you-text: "#A65300"
    working: "#3B74F0"
    working-text: "#2458CC"
    done: "#23945A"
    done-text: "#1A7446"
    problem: "#CC3F28"
  dark:
    primary: "#F1F2F4"
    on-primary: "#141518"
    surface: "#141518"
    sidebar: "#0C0D0F"
    raised: "#1B1C20"
    sunk: "#0F1012"
    text: "#EFF0F2"
    text-soft: "#A6AAB3"
    text-faint: "#90949D"
    line: "rgba(255, 255, 255, 0.075)"
    line-strong: "rgba(255, 255, 255, 0.15)"
    hover: "rgba(255, 255, 255, 0.035)"
    selected: "rgba(255, 255, 255, 0.075)"
    track: "rgba(255, 255, 255, 0.17)"
    veil: "rgba(0, 0, 0, 0.55)"
    needs-you: "#F0A04B"
    needs-you-text: "#F3B26C"
    working: "#6E9BFF"
    working-text: "#93B4FF"
    done: "#4DBB82"
    done-text: "#6CCB99"
    problem: "#FF8B75"
typography:
  display:
    fontFamily: Inter
    fontSize: 34px
    fontWeight: 600
    lineHeight: 1.15
    letterSpacing: -0.032em
  title:
    fontFamily: Inter
    fontSize: 30px
    fontWeight: 600
    lineHeight: 1.18
    letterSpacing: -0.028em
  heading:
    fontFamily: Inter
    fontSize: 26px
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: -0.026em
  dialog-title:
    fontFamily: Inter
    fontSize: 21px
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: -0.02em
  section:
    fontFamily: Inter
    fontSize: 16px
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: -0.015em
  lead:
    fontFamily: Inter
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: -0.006em
  body:
    fontFamily: Inter
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.45
    letterSpacing: -0.006em
  label:
    fontFamily: Inter
    fontSize: 14px
    fontWeight: 500
    lineHeight: 1.45
    letterSpacing: -0.006em
  small:
    fontFamily: Inter
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.45
    letterSpacing: -0.006em
rounded:
  control: 9px
  item: 12px
  card: 16px
  sheet: 20px
  full: 9999px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  2xl: 36px
motion:
  hover:
    duration: 120ms
    timingFunction: ease
  open:
    duration: 220ms
    timingFunction: cubic-bezier(0.2, 0.7, 0.2, 1)
  sheet:
    duration: 280ms
    timingFunction: cubic-bezier(0.2, 0.8, 0.2, 1)
components:
  button-primary:
    backgroundColor: "{colors.light.primary}"
    textColor: "{colors.light.on-primary}"
    typography: "{typography.label}"
    rounded: "{rounded.control}"
    height: 36px
    padding: 0 14px
  button-secondary:
    backgroundColor: "{colors.light.raised}"
    textColor: "{colors.light.text}"
    typography: "{typography.label}"
    rounded: "{rounded.control}"
    height: 36px
    padding: 0 14px
  field:
    backgroundColor: "{colors.light.raised}"
    textColor: "{colors.light.text}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    height: 36px
    padding: 0 12px
  card:
    backgroundColor: "{colors.light.raised}"
    textColor: "{colors.light.text}"
    rounded: "{rounded.card}"
  nav-item:
    textColor: "{colors.light.text-soft}"
    typography: "{typography.label}"
    rounded: "{rounded.control}"
    height: 34px
    padding: 0 10px
---

# Launchpad design

The screens are on the [design canvas](https://claude.ai/artifact/MSboBMNydXYFzCaMMbvTtD). Build from the pages "New design", "Sessions and agents", "Projects and Slack" and "On a phone". The pages that start with "Earlier" hold rejected rounds, and "Sample app" is the made-up booking app the previews show. The canvas is private to Samuel until it is shared.

This file holds the rules behind the screens. If the two disagree, ask which one is right.

## Overview

Launchpad should feel like a finished, quiet tool: closer to Linear, Apple, Notion or Attio than to a developer console. It has no theme and no metaphor. What stands out on a screen is the thing that needs a person, and nothing else.

Two ideas carry the whole product:

- **The list of decisions.** Home is "For you": what needs you, answered right there in the list, and below it what moves without you.
- **The ring.** Every story has a small ring with one segment per criterion. Filled segments have passed. It is the same ring in every list, on every story and on the phone.

### Logo

The logo is the duck pilot, in one colour.

- `@logo/mark.svg` goes on light backgrounds, `@logo/mark-dark.svg` on dark ones. Don't invert the light one: the duck turns into a photo negative.
- Next to the mark, "Launchpad" is set in Inter Semibold with -0.015em letter spacing.
- Never show the mark smaller than 22px, and keep a quarter of its width free around it.
- Don't recolour it, tilt it or put it in a coloured shape. It appears once per screen and never as decoration.

## Colors

Surfaces and text are neutral. There are only four colours, and each has one meaning:

| Colour | Meaning |
| --- | --- |
| Amber, `needs-you` | A person has to do something |
| Blue, `working` | Agents are working. Also selection, focus and switches that are on |
| Green, `done` | Passed, approved or merged |
| Red, `problem` | Something failed |

Use the `-text` version for words and the plain version for rings, dots and fills. The main button is ink, not a colour, so it never competes with a status.

Light is the default. Dark uses the same names with the values from the `dark` group. All text reaches a contrast of at least 4.5:1 on every surface, in both.

Each project has its own small colour square. That is the only other colour in the product. A preview of someone's app keeps that app's own look.

## Typography

Everything is set in Inter, with the system font as fallback. Numbers use tabular figures so they don't jump while they count.

Weight carries the hierarchy: 600 for titles, 500 for things you can click, 400 for reading. Nothing is smaller than 13px, and nothing is in capitals. On a phone, `body` and `label` become 16px, `small` stays at 13px or above, and `display` becomes 30px.

## Layout

- **Sidebar:** 236px wide, on the `sidebar` colour. The content sits beside it as one large surface.
- **Content:** one centred column. Lists, decisions and settings are at most 820px wide, however wide the window is. Only trying or comparing an app uses the full width.
- **Side panel:** only when something is selected that has settings, such as a workflow step.
- **Phone:** four tabs at the bottom: For you, Stories, Sessions and Ask. Everything you can tap is at least 44px high. Dialogs become sheets from the bottom.

Stakeholders get the same layout with fewer entries, not a different one.

## Elevation & Depth

Depth comes from a hairline and a soft shadow, not from filled boxes.

| Level | Used for | Light |
| --- | --- | --- |
| 1 | Buttons, fields | `0 0 0 1px rgba(20,22,30,.07), 0 1px 2px rgba(20,22,30,.05)` |
| 2 | Cards | `0 0 0 1px rgba(20,22,30,.07), 0 2px 4px rgba(20,22,30,.03), 0 16px 36px -16px rgba(20,22,30,.16)` |
| 3 | Dialogs, sheets | `0 0 0 1px rgba(20,22,30,.08), 0 24px 80px -12px rgba(20,22,30,.40)` |

In dark, the hairline is white at 8 to 10% and the shadow is black. Don't put a card inside a card. Use a line or space instead.

## Shapes

Corners grow with size: controls 9px, items in a list 12px, cards 16px, sheets 20px. People are circles. Projects are small rounded squares.

## Motion

Motion shows where something came from, and then stops. A row opens in 220ms and a sheet rises in 280ms. Nothing pulses, spins or shimmers while agents work: the line of text and the ring say it. With reduced motion switched on, nothing moves.

## Voice & Content Strategy

Write the way you would tell a colleague.

- **Say what is needed first.** "Two things need you", not "Dashboard".
- **Say the state in a few words.** "Ready to try", "Paused at 3 of 6 criteria", "Codex is reviewing, all 4 criteria passed".
- **Give a question everything it needs:** the options, what each one leads to, and which one is recommended.
- **Name the action on the button.** "Use the whole week", not "Confirm".
- **Use everyday words.** Say "agent", "story", "preview", "criteria". Leave out run numbers, model names and branch names unless someone opens the details.
- Use sentence case. No exclamation marks.

## Components

- **Decision row:** ring, title, one line of state. It opens in place with everything needed to decide, and has one main button. After you decide, the row stays for a moment with "Undo".
- **Buttons:** one ink button per decision. Everything else is secondary or plain text.
- **Ring:** 20px, one segment per criterion, coloured by who has to act. Always with the same fact in words next to it.
- **Preview:** the real running app in a frame, never a screenshot when it can be live. It only appears when the change can be seen. Otherwise the row shows what was checked, and there is no "Try it" button.
- **Workflow:** a plain column from top to bottom. The part that repeats sits in one shaded group with one return arrow. It is not a free canvas.
- **Session:** the conversation with an agent. Tool output is folded into one line, such as "Changed 2 files and ran the sign-in tests".
- **Segmented control:** for two to four choices that are always visible.
- **Switch:** for settings that apply immediately.

## Do's and Don'ts

- Do let a screen be mostly empty when nothing needs the person.
- Do show the same story the same way everywhere.
- Don't use colour to make something look nice.
- Don't rely on colour alone. The words must say it too.
- Don't show logs, percentages or progress bars where one sentence is enough.
- Don't add badges, tags or icons that nobody acts on.
