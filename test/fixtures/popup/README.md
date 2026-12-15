# Popup regression checks

Run `npm run check:scope -- browser-extension` with Chrome installed (or set
`CHROME_BIN`). The browser runs the real popup entry and styles with simulated
runtime messages, session inventory, update status and clipboard. This does
not verify Native Messaging or installed assistants. A missing browser skips
the cases and does not count as verification.

Only the exclusive conflict screen has reviewed references. Inspect
`artifacts/popup/{en,zh}/{before,after,diff}.png` for changes marked in pink.
The viewport is 360 × 600 at 1×, with fixed time, messages and font stack.
References use macOS Chrome with Arial and PingFang SC. Rasterization and
fallback fonts vary by platform. For exact comparison in that environment run
`COSPACE_POPUP_STRICT=1 npm run check:case -- test/browser-popup.test.ts`.
Tests never write references. Review both languages manually before replacing
either fixture in a separate, intentional change.

The normal suite verifies that inserting a legacy prompt into a fully
configured screen fails the absence check. To reproduce a remaining overlap
with the restart notice, run
`COSPACE_POPUP_REPRO=1 npm run check:case -- test/browser-popup.test.ts`.
It currently fails on the extra textarea and saves each restart.png next to
the diff. Make that assertion unconditional with the UI fix. Do not use the
current settings page as a visual reference.
