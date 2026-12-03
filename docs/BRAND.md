<img src="../web/logo-512.svg" align="right" width="88" alt="">

# cartridge — brand

The identity is the artifact the project is named after: a game cartridge.
Matte black plastic, an aged bone-gray shell, a label carrying the rainbow,
and the gold edge connector. The wordmark is a hand-drawn 5×7 pixel font with
a chrome fill, pre-rendered to SVG rects so it is bit-identical on every
machine — which is the whole point of the project.

## Palette

| token   | hex       | use |
|---------|-----------|-----|
| void    | `#0b0b0c` | backgrounds (matte black plastic) |
| surface | `#131315` | panels, cards |
| line    | `#232326` | borders, rules |
| shell   | `#e9e4d8` | headings, the cart shell (bone plastic) |
| fg      | `#d6d3cb` | body text |
| dim     | `#8a8578` | secondary text |
| gold    | `#f3c157` | interactive accent, the edge connector (gradient to `#6b4a16`) |
| live    | `#4ade80` | "bots live" status only |

Label rainbow (appears only inside label areas and as the sidebar hairline):
`#ff4f4f` `#ff9f2e` `#ffd93b` `#3fcf6e` `#3f8cff` `#9a6bff`

## Assets (`web/`)

- `banner.svg` / `banner.png` — README hero and og:image social card
- `logo-512.svg` — the full cartridge mark (use for avatars / app icons)
- `logo.svg` — horizontal lockup (dark backgrounds only)
- `favicon.svg` — tile icon; copied to each `cartridges/*/site/icon.svg`
  (same-dir copies because each game site is served at a different root)
- `badges/*.svg` — README badges in the brand style

## Voice

The project is lowercase `cartridge`; games are their own brands in caps
(SHIELDWALL, PILLDRIVER, ORBS). Page titles: `Name — tag · cartridge`.
Cart-label vernacular is welcome: spec chips, `PLEASE INSERT CARTRIDGE`.

## Regenerating the PNGs

```sh
qlmanage -t -s 1280 -o /tmp web/banner.svg          # renders square-padded
sips --cropToHeightWidth 320 1280 /tmp/banner.svg.png --out web/banner.png
qlmanage -t -s 512 -o /tmp web/logo-512.svg
sips --cropToHeightWidth 512 512 /tmp/logo-512.svg.png --out web/logo-512.png
```
