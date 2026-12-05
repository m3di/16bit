# Draft: M8, the UI pass

A brief for the focused UI pass the maintainer starts after M7 (maintainer, 2026-12-05). It is parked until they start it: the lead dispatches nothing from it on its own. When the maintainer starts it, the lead checks it against `main`, turns it into `team/backlog-M8.md`, and asks the open questions at the end.

**Goal:** 16bit's UI is designed as a whole rather than screen by screen. Today seven screens follow a mockup, and the rest were built from DESIGN.md's general rules while waiting for one. The pass learns from comparable products, settles a design system, mocks up every screen, and then builds it.

## Where the UI stands (at dfaf321)

- **Direction:** light, thin and quiet. Hairlines, two font weights, dense but calm rows, and the 16-bit brand in small doses: pixel avatars, the 16-colour palette, size squares (DESIGN.md "Principles").
- **Mockups** (`design/mockups/*.dc.html`, from a design canvas): Home (light and dark), a hub's Main, Work, Task, Workspace settings and Hub settings.
- **Tokens** are CSS variables mapped into Tailwind (DESIGN.md "Tokens"). Components are in `apps/web/src/ui/` and shown on `/kit`.
- **Built without a mockup**, listed in DESIGN.md "Screens without a mockup", most of them waiting for the maintainer:
  - sign-in;
  - the rich text toolbar;
  - settings' dialogs, menus and pickers;
  - every block state;
  - "No view yet";
  - the composer (root views);
  - freshness;
  - the comment parts (React, tombstones, the `@` picker, mention style);
  - the document, comments and activity blocks in views;
  - template export and import;
  - and, from M7, webhooks and export in hub settings.
- **Not designed at all:** search (there is no search UI yet), the item page's Stages strip and test-case bars, generated history sentences, and mobile (DESIGN.md "Responsiveness").
- **Open kit questions from M6:** the mention style, the composer's border, and where the mention picker opens.

## Steps

1. **Research.** Study comparable products' UI and write `docs/research/ui.md`: per product, the patterns worth taking and the ones to avoid, with screenshots kept out of git. The products are those 16bit overlaps with:
   - **Notion:** pages, databases, views, and comments in documents.
   - **Linear:** density, keyboard use, issue pages, and activity.
   - **Airtable:** tables, field types, and views.
   - **Fibery:** typed entities, relations, and views over one schema.
   - **Coda:** documents mixed with tables.
   - **Plane:** open-source tracking.
   - The maintainer may add or drop any.

   The study looks at specific topics:
   - navigation between workspaces, hubs and folders;
   - table density and inline editing;
   - the item page's layout;
   - comments, mentions and reactions;
   - activity and history;
   - view building (our composer);
   - settings;
   - empty and error states;
   - the command palette and search;
   - how agents' work is shown beside people's.
2. **Design system v2.** Tokens (colour, type, spacing, radius, motion), then components with every state, in light and dark. DESIGN.md is rewritten from it.
3. **Mockups:** every screen and block in every state, including the ones listed above, and search.
4. **Build:**
   - tokens and kit components first (design-system);
   - then screens (frontend), each against its mockup;
   - QA's visual and accessibility checks on each.

## Open questions for when it starts

- **Tool.** Earlier mockups came from a design canvas (Claude Design), which needs nothing more from us. Figma is easier to hand to people, but its MCP access on the free plan may be limited. Check that first, then choose. The existing `.dc.html` format is the fallback either way.
- **Keep or revisit the direction:** does the research refine "light, thin, quiet" with the 16-bit touches, or start over?
- **Scope:** does mobile come into this pass?
- **Who reviews the mockups,** and is it one review at the end or one per area?

## Found during M7, to settle in this pass

- **Dates in UTC.** When the API refuses a browser's zone name (old names such as `CET`), the views fall back to UTC for the session (BLD-70, #397). Nothing on screen says so yet. Decide whether, and where, to show "Dates shown in UTC".
- **Scroll boxes as tab stops.** An overflowing table box becomes a tab stop only when nothing inside it takes focus (BLD-5, #404). A table whose only controls sit in one column can still hide its other columns from a Safari keyboard user. Making every overflowing box a stop fixes that, at the cost of one more Tab on each settings table at phone width.
- **Deep links past the first rows.** Closing the sheet for an item outside every loaded window still leaves focus on `<body>` (BLD-18, #402). Decide where it should go instead: the folder heading, the first row, or the item's row after loading its window.
