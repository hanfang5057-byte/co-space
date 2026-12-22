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
files. If site copy changes, regenerate the subsets from the upstream variable
fonts before shipping so no glyph falls back to a system font.
