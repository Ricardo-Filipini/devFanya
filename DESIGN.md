# Design System: FANYA Personal Workspace

## 1. Visual Theme & Atmosphere

**Calm Commercial Craft** — Daily App Balanced (Density 5/10), Predictable Structured (Variance 3/10), Fluid CSS (Motion 4/10).

FANYA feels like a refined, trustworthy desktop-class productivity tool built for everyday clarity: crisp white working surfaces, soft neutral navigation rail, generous breathing room, and disciplined visual hierarchy. Nothing flashes, pulses, or begs for attention unless it genuinely needs a human decision. Every screen answers two questions in under a second: *where am I?* and *what is the clearest next action?*

---

## 2. Color Palette & Roles

Single calibrated neutral family (Zinc) with **one restrained commercial accent** (Cobalt) and quiet semantic status tints. Pure black (`#000000`), purple/indigo AI washes, and neon gradients are strictly forbidden.

- **Pure Surface** (`#FFFFFF`) — Primary working canvas, cards, inputs, modals, and app containers.
- **Paper Canvas** (`#FAFAFA`) — Subtle backdrop behind elevated workspaces and split panes.
- **Rail Tint** (`#F4F4F5`) — Navigation sidebar surface and quiet segmented-control tracks.
- **Graphite Ink** (`#18181B`) — Primary typography, headings, active navigation text, and high-contrast primary actions.
- **Slate Secondary** (`#52525B`) — Body copy, readable summaries, and secondary labels.
- **Muted Steel** (`#71717A`) — Metadata, timestamps, counters, and placeholder text.
- **Hairline Border** (`#E4E4E7`) — 1px structural dividers, panel outlines, and input strokes.
- **Cobalt Accent** (`#1D4ED8` / soft tint `#EFF6FF` / border `#BFDBFE`) — Single restrained brand/attention accent used deliberately for active focus rings, key call-to-action highlights, interactive links, and active state indicators.
- **Forest Status** (`#047857` / tint `#ECFDF5`) — Connected services, saved confirmations, and private-local guarantees.
- **Warm Amber** (`#B45309` / tint `#FFFBEB`) — Items awaiting human approval (Public Scope review, Research identity confirmation, unsaved fix preview).
- **Crimson Alert** (`#BE123C` / tint `#FFF1F2`) — Destructive actions and runtime errors.

---

## 3. Typography Rules

- **UI Sans (`Plus Jakarta Sans`, system sans fallback):** Clean geometric clarity with refined character. Headings use `letter-spacing: -0.02em`, weight `600`, and controlled scale (`clamp(1rem, 0.95rem + 0.35vw, 1.25rem)` for page/section headers). Never screaming.
- **Body Copy:** `14px` (`0.875rem`) base with relaxed `1.55` line-height, comfortable `65ch` reading measure on prose blocks.
- **Monospace (`JetBrains Mono`, ui-monospace fallback):** File paths, code editors, diffs, redirect URIs, model identifiers, and high-density counters (`font-variant-numeric: tabular-nums`).
- **Banned:** `Inter`, generic serif fonts (`Times New Roman`, `Georgia`), all-caps decorative marketing banners, and emoji clutter.

---

## 4. Component Stylings

- **Primary Buttons:** Graphite Ink (`#18181B`) fill with Pure Surface (`#FFFFFF`) text, subtly rounded corners (`6px`), tactile press (`active:translate-y-[0.5px]`), and Cobalt focus ring. For key commercial conversion actions (e.g., "Conectar com Google", "Criar app"), Cobalt Accent (`#1D4ED8`) may be used sparingly — never more than one accented CTA per screen.
- **Secondary & Ghost Buttons:** Pure Surface (`#FFFFFF`) with 1px Hairline Border (`#E4E4E7`), hover surface `#F4F4F5`. Minimum `36px` height on desktop, `44px` tap target on mobile (`< 768px`).
- **Cards & Lists:** Prefer flat, cleanly bounded containers (`8px` corner radius, `1px solid #E4E4E7`, whisper shadow `0 1px 2px rgba(24,24,27,0.04)`) or clean hairline row dividers for lists. Never nest bordered cards three levels deep.
- **Inputs & Forms:** Clear label above input, subtle helper text when genuinely needed, inline error message below. White fill, `1px` border, `2px` Cobalt focus ring (`rgba(29, 78, 216, 0.22)`).
- **Disclosure & Secondary Config:** Developer/advanced details (like local OAuth credentials when `.env` is configured) collapse cleanly inside native `<details>` disclosures so end-users see only simple, one-click actions.
- **Loading & Empty States:** Calm skeleton shimmers matching layout proportions or concise one-line status bars. Empty states state clearly what belongs here and offer one direct action.

---

## 5. Layout & Responsive Principles

- **Viewport Safety:** Root layout uses `min-h-[100dvh]` (never `h-screen`) and strictly prevents horizontal overflow on every viewport width.
- **Desktop (`>= 768px`):** Fixed `240px` left navigation rail (`Rail Tint`) + full-height scrolling main workspace (`Pure Surface` / `Paper Canvas`) with a crisp `52px` single-row page header.
- **Mobile & Small Screens (`< 768px`):** Left rail collapses into a clean top header bar (`52px`) with a `44px` menu trigger opening a native `<dialog>` slide-over navigation drawer (backdrop dim, Escape & tap-outside dismiss, instant navigation close). Multi-column split views (such as App Edit Mode) collapse cleanly into a segmented mobile view switcher (`Chat` | `Prévia`) so nothing is hidden or squashed.
- **Containment:** Reading and form pages constrain to `max-w-3xl` (or `max-w-5xl` for grids/lists) with responsive horizontal padding (`px-4 sm:px-6`).

---

## 6. Motion & Interaction

- **Restrained Fluidity:** `150ms–200ms` cubic-bezier `(0.16, 1, 0.3, 1)` transitions strictly on `transform`, `opacity`, `background-color`, and `border-color`.
- **Respect Reduced Motion:** Honor `@media (prefers-reduced-motion: reduce)` globally.
- **Predictable Feedback:** Immediate visual feedback on click, clear inline save/sync confirmations, no surprise modal popups blocking content mid-flow.

---

## 7. Anti-Patterns (Strictly Banned)

- No `Sparkles` icons, wand icons, purple/violet/indigo gradients, or glowing neon shadows.
- No emojis in UI chrome or buttons.
- No `Inter` font or pure `#000000` black.
- No marketing clichés ("Potencialize", "Revolucione", "Sem esforço") or fake invented telemetry numbers.
- No nested pill soup (`rounded-full` badges on every line) — use restrained rectangular tags (`rounded`, `11px`–`12px`) only when carrying real state.
- No cramped sidebars or unscrollable split panes on mobile screens (`< 768px`).
