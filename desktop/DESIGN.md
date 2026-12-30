# Domo desktop

Follow [the Domo design system](../docs/design-system.md). The TSX entry uses native views, a fixed navigation rail and a centered content column. Keep semantic colors in `src/design`, and share the button, input and decision components between pages. Preserve stable test IDs and accessible names for keyboard and screen reader access.

| Change | Feedback | Reduced motion |
| --- | --- | --- |
| Navigation, buttons and selection | Selected surface and native focus, hover and press states | Color only |
| Pending decision | Disable offers and show Working… until confirmed | Same |
| Incoming text | Update the existing Markdown view in place | Same |
| Waiting for a reply | Material-specific thinking matrix and status label | Static matrix |
| Pixel Glow | Input wave and ambient light | Freeze shaders |
| Aqua | Stripes and joined bubble tails | Static |
| Settings | Modal with click-away and Escape | No required motion |

Check the 900 × 720 fixture, narrow task list, both adaptive palettes and the two fixed appearances. Compare macOS text layout, effects and keyboard behavior against the Rune reference on macOS before release.
