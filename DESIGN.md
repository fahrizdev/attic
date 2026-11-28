---
name: Attic
description: Near-black infrastructure page, hairline structure, one blue accent, heavy tight grotesk.
colors:
  ground: "#06070b"
  surface: "#0b0d13"
  surface-raised: "#10131b"
  text: "#eceef4"
  muted: "#8e97ab"
  faint: "#7a8398"
  accent: "#6ea0ff"
  accent-ink: "#9dbcff"
  ok: "#4fd1a1"
  bad: "#ff7a7f"
  button-white: "#ffffff"
  button-white-hover: "#d9dfee"
  code-text: "#cfd6e6"
  code-string: "#8fe0bf"
  app-paper: "#ffffff"
  app-chrome: "#f4f5f7"
  app-line: "#e5e7eb"
  app-ink: "#0b0c0e"
  app-muted: "#5b6168"
  app-smart: "#2b50e6"
  app-good: "#167a45"
  app-bad: "#b42318"
typography:
  display:
    fontFamily: "Hanken Grotesk, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif"
    fontSize: "clamp(44px, 7.4vw, 92px)"
    fontWeight: 800
    lineHeight: 0.98
    letterSpacing: "-0.04em"
  headline:
    fontFamily: "Hanken Grotesk, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif"
    fontSize: "clamp(30px, 4vw, 48px)"
    fontWeight: 700
    lineHeight: 1.04
    letterSpacing: "-0.035em"
  title:
    fontFamily: "Hanken Grotesk, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif"
    fontSize: "21px"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.02em"
  body:
    fontFamily: "Hanken Grotesk, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif"
    fontSize: "17px"
    fontWeight: 400
    lineHeight: 1.6
  label:
    fontFamily: "JetBrains Mono, ui-monospace, SF Mono, Menlo, monospace"
    fontSize: "12.5px"
    fontWeight: 500
    lineHeight: 1.4
  code:
    fontFamily: "JetBrains Mono, ui-monospace, SF Mono, Menlo, monospace"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.75
rounded:
  xs: "4px"
  sm: "8px"
  md: "10px"
  lg: "14px"
  frame: "16px"
  pill: "999px"
spacing:
  gutter: "24px"
  section: "112px"
  section-mobile: "80px"
  head-gap: "48px"
  cell: "28px"
  container: "1160px"
components:
  button-primary:
    backgroundColor: "{colors.button-white}"
    textColor: "{colors.ground}"
    rounded: "{rounded.md}"
    padding: "0 20px"
    height: "46px"
  button-primary-hover:
    backgroundColor: "{colors.button-white-hover}"
  button-primary-sm:
    backgroundColor: "{colors.button-white}"
    textColor: "{colors.ground}"
    rounded: "{rounded.md}"
    padding: "0 16px"
    height: "40px"
  button-secondary:
    backgroundColor: "transparent"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    padding: "0 20px"
    height: "46px"
  panel-grid:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.lg}"
    padding: "28px"
  tab-selected:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.text}"
    padding: "20px 24px"
    height: "64px"
  code-block:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.code-text}"
    rounded: "{rounded.md}"
    padding: "18px 20px"
    typography: "{typography.code}"
  chip-failure:
    textColor: "{colors.text}"
    rounded: "{rounded.pill}"
    padding: "6px 12px"
  provider-chip:
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    padding: "10px 16px"
  toast:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    padding: "12px 18px"
  product-window:
    backgroundColor: "{colors.app-paper}"
    textColor: "{colors.app-ink}"
    rounded: "15px"
  tier-pill-cheap:
    backgroundColor: "{colors.app-chrome}"
    textColor: "{colors.app-ink}"
    rounded: "{rounded.xs}"
    padding: "2px 8px"
  tier-pill-smart:
    textColor: "{colors.app-smart}"
    rounded: "{rounded.xs}"
    padding: "2px 8px"
---

# Design System: Attic

## Overview

**Creative North Star: "The Hairline Ledger"**

A dark infrastructure page that reads like a ledger: near-black ground, structure drawn entirely by razor-thin white-alpha rules and a strict grid, one heavy tight grotesk for voice, one blue for emphasis. The page says what Attic is, then proves it with the real product window. Nothing decorates; every line either divides content or carries it.

Density is calm and generous: 112px between sections, 24px gutters, a 1160px container. Hero and final call to action are centred; every section below the hero is a hairline-topped header (heading left, lead right) over a bordered grid. A single ambient radial glow of blue sits behind the top of the page and nowhere else.

The product window is the one deliberate rupture: a faithful LIGHT-theme reproduction of the real app dashboard inside the dark page, labeled "sample data". It is an intentional component, not a theme inconsistency (see Components).

**Key Characteristics:**
- Near-black ground with one top-centre ambient blue glow.
- Hairlines (9% and 18% white alpha) are the only structure; no box-shadows exist.
- One sans family (Hanken Grotesk) for headings and body; mono only for code, model IDs and log lines.
- One blue accent; white is the primary action colour.
- Tier colour code taken from the real app: neutral = cheap tier, blue = smart tier.
- Motion is sparse: scroll reveal and one authored request-log fill.

## Colors

A monochrome blue-black ladder with a single cool blue accent and two semantic signal colours.

### Primary
- **Signal Blue** (#6ea0ff): focus ring, selection fill, active-tab underline on mobile, the "smart tier" bars. Rare; never a button fill.
- **Signal Blue Ink** (#9dbcff): blue as text, for keys and keywords in mono code and viz.

### Secondary
- **Pass Green** (#4fd1a1): check marks in the trust row, "tested" provider status, success in viz.
- **Fail Coral** (#ff7a7f): failure marker in viz only.

### Neutral
- **Void** (#06070b): page ground, code-block fill, primary button text.
- **Panel** (#0b0d13): fill of bordered grids (steps, workflows).
- **Panel Raised** (#10131b): selected tab, toast.
- **Paper White** (#eceef4): primary text.
- **Mist** (#8e97ab): secondary text, leads, inactive nav.
- **Dim** (#7a8398): footnotes, code comments, footer.
- **Button White** (#ffffff) and **Button White Hover** (#d9dfee): the primary action.
- **Hairline** (rgba(255,255,255,.09)) and **Hairline Strong** (rgba(255,255,255,.18)): dividers and control outlines; implemented as CSS alpha values, see sidecar.

### Product-window palette (light, scoped to the sample app)
`app-*` tokens (paper, chrome, line, ink, muted, smart blue #2b50e6, good green #167a45, bad red #b42318) exist only inside the product window. They mirror the real app and must not leak into page chrome.

### Named Rules
**The One Blue Rule.** Blue marks the smart tier and interactive focus. It is never a surface fill or a button.
**The White Action Rule.** The primary button is solid white on black. Colour is for status, not for asking.
**The Scoped Light Rule.** Light-theme values live only inside the labeled product window.

## Typography

**Display and Body Font:** Hanken Grotesk (variable 400-800, self-hosted woff2, fallback system sans)
**Mono Font:** JetBrains Mono (400-500, self-hosted, fallback ui-monospace)

**Character:** A heavy, tightly tracked grotesk that shouts once per section, over a quiet reading body. Mono is reserved for things that are literally code.

### Hierarchy
- **Display** (800, clamp(44px, 7.4vw, 92px), 0.98, -0.04em): the hero headline, two stacked lines; line two in Mist.
- **Headline** (700, clamp(30px, 4vw, 48px), 1.04, -0.035em): section titles; the final call-to-action scales to clamp(34px, 5vw, 60px).
- **Title** (600, 21px step / 24px workflow panel, 1.2, -0.02em to -0.025em): step and panel headings.
- **Body** (400, 17px, 1.6): copy; leads 18px (clamp 18-21px in hero) in Mist, capped around 34em.
- **Label** (mono 500, 12.5px): tier pills, provider status, sample-data tags. Sentence case, never uppercase.
- **Code** (mono 400, 14px, 1.75): workflow code blocks.

### Named Rules
**The One Family Rule.** Headings and body share one grotesk; contrast comes from weight and tracking, not a second face.
**The Mono Means Code Rule.** Mono appears only for code, model IDs, URLs and log lines.

## Layout

Single column inside a 1160px container with 24px gutters. Sticky top bar: three-column grid (brand, centred nav, action), 64px tall. Sections are spaced 112px (80px under 900px) and open with a hairline-topped header: heading 5fr, lead 6fr, 48px gap, bottom-aligned. Below them sit bordered grids: three equal step cells, a 4fr/8fr workflow tabs-and-panel, a 220px/1fr fact list. Hero is centred with 88px top padding.

At 900px and under: grids collapse to one column, workflow tabs become a horizontal scroll strip with an accent underline on the selected tab, nav moves to a second scrollable row, the app band goes 2-up, and the request log drops to a two-column stack hiding latency and cost. Touch targets are at least 44px.

## Elevation & Depth

Flat. There are no box-shadows anywhere. Depth is tonal and linear: Void ground, Panel fills inside hairline borders, Panel Raised for selected or floating states. The product window gets a 1px gradient edge (white .28 to .06 to .10) as a rim, not a shadow. The sticky bar gains a blurred translucent fill (rgba(6,7,11,.86), blur 10px) and a hairline once scrolled.

### Named Rules
**The No-Shadow Rule.** Separation is a 1px line or a tonal step, never a shadow.
**The One Glow Rule.** The only glow is the top-centre ambient radial (rgba(86,128,255,.42) fading by 75%); no glows on cards or buttons.

## Shapes

Gentle, uniform corners over hairline borders. Radii: 4px (pills in the app, bar lines 3px), 8px (nav links, viz tiles), 10px (buttons, code, provider chips, toast), 14px (bordered grids), 16px (product frame), 999px (failure chips). Grids clip children with overflow hidden so internal dividers are single hairlines. Focus is a 2px accent outline, 3px offset, 6px radius.

## Components

### Buttons
- **Shape:** 10px radius, 46px tall (40px small in the bar, 44px on mobile), 600 weight 16px (15px small).
- **Primary:** solid white, Void text, 0 20px padding. Hover steps to #d9dfee.
- **Secondary:** transparent, Paper text, 1px Hairline Strong border; hover border becomes Paper.
- **Motion:** colour/border transitions of 200ms; disabled under reduced motion.

### Navigation
Transparent sticky bar; brand is a white 8px-rounded tile with a dark "A" glyph mark plus the name in 700 19px. Links Mist 15px/500, hover to Paper, 8px radius. Bar gets blur and hairline after 8px of scroll.

### Bordered Grids (steps, workflows)
Panel fill, 14px radius, 1px Hairline, cells split by single hairlines. Each step carries a 96px "viz": Void fill, 8px radius, mono 12.5px text, with thin 6px bars (neutral, blue for smart tier, coral stub for the failure point).

### Workflow Tabs
Vertical list (horizontal on mobile) of 64px-min tabs, Mist inactive, Panel Raised plus Paper when selected; ARIA tablist with arrow-key navigation. Panel shows a title, Mist paragraph and a code block.

### Code Block
Void fill, Hairline border, 10px radius, mono 14px, comments Dim, keys Signal Blue Ink, strings #8fe0bf.

### Chips
Failure chips: 999px pill, Hairline Strong border, Paper 14px. Provider chips: 10px radius, 600 16px name plus mono status; "tested" status in Pass Green, "untested" in Mist.

### Fact and Limits Lists
Hairline-ruled rows, no bullets: 220px bold label with Mist detail, and limits with a Paper bold lead-in.

### FAQ Disclosures
Hairline-ruled details, 19px 600 summary, 48px min height, a plus/minus glyph in Mist on the right.

### Toast
Fixed bottom-centre, Panel Raised, Hairline Strong, 10px radius, status role. Fades and rises 12px over 200ms.

### Product Window (signature, intentional light theme)
A faithful, labeled reproduction of the real Attic app dashboard, in LIGHT theme on the dark page. Frame: 16px radius with gradient hairline rim; window chrome with three grey dots and the title "Attic · sample data"; system font stack (the app's own, not the page's). Content: header with tier ladder pills, a six-up stats band (22px tabular figures, 1px gap-line grid), and a "Recent requests" table. Tier pills are mono: neutral grey for cheap tier, blue tint (#2b50e6 on 10% blue) for smart tier. The caption "Sample data. The window shows the real app layout." must remain. Rows fade-and-rise in sequence (450ms offset, 520ms stagger) once, when the table enters view; the handoff row's second pill fades in last. This is the page's single authored motion moment.

## Do's and Don'ts

### Do:
- **Do** build structure from 1px Hairline (rgba(255,255,255,.09)) rules and bordered grids on a Void (#06070b) ground.
- **Do** keep Hanken Grotesk 700-800 with negative tracking (-0.035em to -0.04em) for headings and the same family for body.
- **Do** keep primary actions solid white (#ffffff) with Void text.
- **Do** label any demonstration data "sample data" and keep light-theme values inside the product window.
- **Do** use Signal Blue only for the smart tier, focus, and selection; mono only for real code.
- **Do** respect reduced motion: reveals and the log fill become instant.
- **Do** keep honest limits and security facts as plain ruled lists with the same weight as marketing sections.

### Don't:
- **Don't** add box-shadows, floating cards, icon tiles or extra glows; depth is tonal.
- **Don't** fill surfaces or buttons with blue.
- **Don't** introduce a second display face or use mono for decoration.
- **Don't** let the product window's light palette bleed into page chrome.
- **Don't** invent proof: no customers, logos, benchmarks, pricing or investor claims.
