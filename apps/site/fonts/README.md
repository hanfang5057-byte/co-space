# CoSpace site fonts

These WOFF2 files are self-hosted so the published site does not depend on fonts
installed on a visitor's machine. They are variable subsets of open-source
Google Fonts families:

- Noto Serif SC — display copy
- Noto Sans SC — body copy
- JetBrains Mono — labels and commands
- Inter Tight — the CoSpace wordmark

The subset covers the characters used by the current Chinese and English site
copy. The license texts in this directory are the upstream SIL Open Font License
files.

## Rebuild

The rebuild script downloads the upstream variable fonts, subsets them to the
characters in `apps/site/copy.tsx` and `apps/site/Site.tsx`, verifies glyph
coverage, and writes `coverage.json`:

```sh
python3 -m pip install fonttools brotli
python3 apps/site/fonts/rebuild.py
```

`coverage.json` is checked by the site test suite, so copy changes that add a
character require a rebuild before the fonts can ship. Do not hand-edit the
WOFF2 files or the coverage manifest.
