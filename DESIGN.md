---
version: alpha
name: Pasture Glass
description: "A gentle, storybook iOS style: every screen is a full-bleed flat-vector landscape — hazy blue sky, two teal ridgelines, a sage meadow — with white rounded type set directly on the scenery. Content floats in frosted white glass panels with a bright top rim. A fluffy white mascot with a blush face is the emotional centre, and the one solid control is a deep navy pill with a darker lip. A pale butter yellow is the only warm accent."
colors:
  primary: "#2A4A73"
  accent: "#F4E6A6"
  dark:
    sky-top: "#5B8CC6"
    sky-mid: "#8FAFD0"
    sky-low: "#BFCDD6"
    hill-far: "#7CA9AC"
    hill-mid: "#5A9692"
    meadow: "#7DA587"
    meadow-deep: "#5F8C73"
    dusk-peach: "#F3D2B6"
    dusk-ridge: "#3F5F8C"
    bokeh-blue: "#3E7CC2"
    bokeh-aqua: "#9BE7E8"
    glass: "#FFFFFF2B"
    glass-strong: "#FFFFFF42"
    glass-rim: "#FFFFFF8C"
    navy: "#2A4A73"
    navy-lip: "#1F3757"
    text: "#FFFFFF"
    secondary: "#FFFFFFD1"
    tertiary: "#FFFFFF8C"
    sun: "#DCDDAE"
    butter: "#F4E6A6"
    blush: "#FBE5DD"
    beak: "#F2A65A"
    ink: "#1C2B3F"
typography:
  display: { fontFamily: SF Pro Rounded, fontSize: 33px, fontWeight: 600, lineHeight: 1.15, letterSpacing: 0px }
  title: { fontFamily: SF Pro Rounded, fontSize: 27px, fontWeight: 600, lineHeight: 1.15 }
  figure: { fontFamily: SF Pro Rounded, fontSize: 52px, fontWeight: 600, lineHeight: 1.0 }
  section: { fontFamily: SF Pro Rounded, fontSize: 21px, fontWeight: 600, lineHeight: 1.2 }
  row-title: { fontFamily: SF Pro Rounded, fontSize: 17px, fontWeight: 600, lineHeight: 1.25 }
  bubble: { fontFamily: SF Pro Rounded, fontSize: 17px, fontWeight: 500, lineHeight: 1.35 }
  pill: { fontFamily: SF Pro Rounded, fontSize: 17px, fontWeight: 600, lineHeight: 1.0 }
  meta: { fontFamily: SF Pro Rounded, fontSize: 14px, fontWeight: 500, lineHeight: 1.3 }
  eyebrow: { fontFamily: SF Pro Rounded, fontSize: 15px, fontWeight: 500, lineHeight: 1.0, letterSpacing: 2.6px }
rounded:
  icon-tile: 16px
  bubble: 24px
  row: 24px
  card: 30px
  pill: 9999px
  tab-capsule: 9999px
spacing:
  margin: 20px
  card-padding: 18px
  row-gap: 10px
  card-gap: 12px
  section-gap: 26px
  row-height: 72px
  pill-height: 54px
  tab-height: 62px
---

> Historical reference. For the current Pip interface, see [Liquid Glass](docs/liquid-glass.md).

# Design System: Pasture Glass (iOS)

All dimensions are iOS points (front matter writes `px`; 1px = 1pt). Reference device: iPhone 17 Pro, 402pt wide. Sample product: **Pim & Page**, a reading companion with an owlet mascot.

## 1. Visual Theme & Atmosphere

Pasture Glass looks like the first page of a picture book. Each screen is a **full-bleed scene** drawn in flat vector shapes: a sky that fades from clear blue (`#5B8CC6`) to milky haze (`#BFCDD6`), two overlapping sine-wave ridgelines in muted teal, and a sage meadow that fills the lower half. A pale sun disc, a translucent cloud and soft leaf sprigs complete it. Nothing has an outline or a hard shadow.

Type is **white, rounded and centred on the scenery**, with no card behind it on the cover. Containers are **frosted glass**: white at 15–26% with a 1pt rim, bright on top (55%) and fading below (14%).

The **mascot** is the anchor: a cloud-fluffy white owlet with a blush rounded-square face, ink eyes with a white dash highlight, and a tiny orange beak. The single solid control is a **navy pill** (`#2A4A73`) with a 3pt darker lip beneath it, like a pressed felt button.

Three scenes share the system: **Meadow** (cover, home), **Dusk** (blue-to-peach sky over misty ridges, progress) and **Bokeh** (glossy blue with aqua orbs, conversation).

**Key Characteristics:**
- Full-bleed flat landscape: sky gradient `#5B8CC6 → #8FAFD0 → #BFCDD6`, ridges `#7CA9AC` / `#5A9692`, meadow `#7DA587`
- White SF Pro Rounded type, semibold for anything that speaks, medium for anything that explains
- Frosted glass panels: white 15–26%, 1pt gradient rim, 24–30pt continuous radius, no shadow
- Navy pill `#2A4A73` with a 3pt `#1F3757` lip; 54pt tall, full capsule
- Fluffy white mascot with blush `#FBE5DD` face and optional white glow
- Butter `#F4E6A6` as the only warm accent: streak flame, done tick, today's bar, speaker label
- Navy glass tab capsule; selected tab is a solid white capsule

## 2. Color Palette & Roles

### Scenery
- **Sky** `#5B8CC6` → `#8FAFD0` → `#BFCDD6`: always top-to-bottom, the haze lands exactly on the horizon.
- **Far ridge** `#7CA9AC`, **near ridge** `#5A9692`: two sine hills, different frequency and phase so they cross.
- **Meadow** `#7DA587`, sprigs `#5F8C73` at 55%; sun `#DCDDAE`.
- **Dusk**: `#4F7DB4 → #86A9CC → #F3D2B6`, five ridges `#86A2C6 → #2E4A74`. **Bokeh**: `#3E7CC2 → #66AEDD`, orbs `#9BE7E8`.

### Surfaces & ink
- **Glass** white 15% (resting rows), 20% (cards), 26% (current row, dots bubble).
- **Solid white** `#FFFFFF`: the user's own chat bubble, the selected tab, the current step's icon tile. Text on it is Navy.
- **Navy** `#2A4A73`: primary pill, send button, percentage tag, text on white. Lip `#1F3757`.
- **Text** white 100%; **secondary** white 82%; **tertiary** white 55% (rings, unfilled states).

### Accent discipline
- **Butter** `#F4E6A6` marks achievement and "now": never a full button, never body copy. At most three butter elements per screen.
- **Blush** `#FBE5DD` and **beak** `#F2A65A` belong to the mascot only. No red, no saturated green.

Contrast: white on Navy 9.0:1. Text set directly on the meadow is always ≥17pt semibold, otherwise it sits in glass.

## 3. Typography & Hierarchy

| Role | Font | Size | Weight | Tracking | Use |
|---|---|---|---|---|---|
| Display | SF Pro Rounded | 33pt | 600 | 0 | Cover headline, centred, 2 + 1 lines |
| Figure | SF Pro Rounded | 52pt | 600 | 0 | Streak numeral |
| Title | SF Pro Rounded | 27–30pt | 600 | 0 | Greeting, screen title |
| Section | SF Pro Rounded | 21pt | 600 | 0 | "Today's trail" |
| Row title / Bubble | SF Pro Rounded | 17pt | 600 / 500 | 0 | Trail rows, chat copy |
| Pill | SF Pro Rounded | 17pt | 600 | 0 | Button labels |
| Meta | SF Pro Rounded | 14–15pt | 500 | 0 | Dates, durations, averages |
| Eyebrow | SF Pro Rounded | 15pt | 500 | +2.6 | One spaced-caps line per scene ("TALK IT OVER") |

Principles: one rounded family; hierarchy comes from size and opacity, not colour. Sentence case, except one spaced-caps eyebrow. Headlines on scenery are centred; text inside glass is leading-aligned.

## 4. Component & Surface Craft

- **Glass panel**: continuous radius 30pt (cards) or 24pt (rows, bubbles); fill white 15–26%; rim 1pt linear gradient white 55% → 14%; padding 18–20pt. No drop shadow.
- **Navy pill**: capsule, 54pt, `#2A4A73` over a same-shape `#1F3757` copy offset 3pt down. Compact version 40pt with 2.5pt lip. Label white 600.
- **Trail row**: 72pt glass row; 46pt icon tile (16pt radius, white 20%); title + meta; trailing state — butter disc with meadow-green tick (done), navy percentage capsule (current), 1.5pt white ring (upcoming).
- **Mascot**: built from circles and ellipses on a 100-unit grid; face is a 56×44 rounded square, radius 19. Minimum size 56pt.
- **Dots bubble**: 84×46 glass, 15pt radius, three 8pt white dots beside the mascot.
- **Chat bubbles**: companion = glass 22%, white text, butter name tag; reader = solid white, navy text, right-aligned. Both 24pt radius, no tails.
- **Tab capsule**: floating, 28pt side margins, navy 62% with white 30% rim; 7pt inner padding; selected item expands to a white capsule with icon + label, others are 58pt icon-only.

## 5. Layout, Spacing & Rhythm

- Screen margin 20pt; rows 10pt apart; cards 12pt apart; 26pt above a section head.
- Cover: mascot sits on the horizon (~47% height) with ≥24pt of clear meadow before the headline (~60%); the upper 40% is left to sky.
- Home: horizon at 36%, so the list sits on meadow and the greeting on sky. Sun, cloud and sprigs are omitted here — scene decor never sits under text or glass.
- Keep ≥100pt bottom inset for the tab capsule.

## 6. Data, Media & Interactive States

- **Ring**: 9pt white stroke, round cap, on a white 25% track; the mascot sits inside.
- **Bars**: 22pt-wide white 88% capsules, value above in 12pt bold; today's bar is butter and its weekday letter sits in a solid white 24pt disc with navy text.
- **Linear progress**: 6pt white capsule on white 28% track.
- **Pressed**: pill slides 2pt onto its lip; glass rows brighten to 30%. Upcoming items use a ring outline, never grey.
- **Page dots**: active = 22×7 white capsule, inactive = 7pt white 45% dots.

## 7. Do's & Don'ts

**Do**
- Paint a full scene behind every screen; let the horizon line organise the layout.
- Keep the mascot visible on every screen.
- Use glass for containers and solid white only for "this is you / this is now".
- Give the navy pill its darker lip.

**Don't**
- Don't use flat grey, black or pure-white page backgrounds.
- Don't introduce a second accent; butter is the only warm note outside the mascot.
- Don't set small (<17pt) regular-weight white text directly on the meadow.
- Don't copy an existing brand's character; the mascot is original.
