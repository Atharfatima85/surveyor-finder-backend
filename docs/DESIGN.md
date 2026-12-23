# Design

The website keeps the look of the first version: white pages, green accents, a sidebar with the surveyors, a centred search and result cards with a turning distance ring. New features are added in this style; the look itself does not change without the owner's agreement.

| Token | Value | Use |
|---|---|---|
| ink | `#1A1A1A` | text |
| muted | `#555555` | secondary text |
| brand | `#2E7D32` | main buttons, links, focus, active choices |
| brand-soft | `#E8F5E9` | chips, selected items |
| mist | `#F7FAF8` | quiet panels |
| line / field | `#E2EBE4` / `#CFDCD0` | borders / input borders |
| danger / danger-soft | `#C62828` / `#FFEBEE` | errors, deleting, signing out |

- Typeface: Inter, body 15px (16px inputs on touch screens). Icons: lucide, the successor of the Feather icons used before.
- Corners: 10px controls, 16 to 20px cards, round search bar and badges.
- `frontend/src/App.css` holds the original styles, `frontend/src/index.css` the same colours as tokens for newer pages.
- Visible focus, reduced motion respected, no page wider than the screen.
- Every screen has loading, empty and error states with a way forward.
