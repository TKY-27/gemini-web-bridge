export default String.raw`:root {
  color-scheme: light dark;
  --bg: light-dark(#fff, #191a1d);
  --rail: light-dark(#f7f8f9, #131416);
  --hover: light-dark(#f3f4f6, #242529);
  --selected: light-dark(#e7e9ec, #2a2b30);
  --line: light-dark(#e5e7ea, #313236);
  --edge: light-dark(#d4d7dc, #48494e);
  --ink: light-dark(#212329, #eeeef0);
  --sub: light-dark(#60646e, #a6a9b3);
  --accent: light-dark(#1c5c96, #96c5ff);
  --error: light-dark(#a62b2b, #ff9999);
  --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-family: "Public Sans", system-ui, "Hiragino Sans", "Yu Gothic UI", sans-serif;
  background: var(--bg);
  color: var(--ink);
}
* { box-sizing: border-box; }
[hidden], [data-state="loading"] [data-for],
:root:lang(ja) [lang="en"]:not(button), :root:lang(en) [lang="ja"]:not(button) { display: none !important; }
body, h1, h2, p, ol, ul, dl, dd { margin: 0; padding: 0; }
body { font-size: .9375rem; line-height: 1.6; -webkit-text-size-adjust: 100%; }
h1, h2, th, dt, b, strong { font-weight: 630; }
h1, h2 { line-height: 1.4; }
h1 { font-size: 1.375rem; }
h2 { font-size: 1.0625rem; }
p { max-width: 65ch; }
button, select, input { color: inherit; font: inherit; border: 0; background: transparent; padding: 0; }
button, select { cursor: pointer; }
a { color: inherit; text-decoration: none; }
a:not([href]) { opacity: .55; }
button, a { touch-action: manipulation; }
a[href]:hover, button:hover { color: var(--ink); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
:is(main, h1, h2):focus { outline: none; }
code, kbd { font-family: var(--mono); font-size: .875rem; overflow-wrap: anywhere; }
.sr, .skip:not(:focus) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.skip:focus { position: fixed; top: .5rem; left: .5rem; background: var(--bg); z-index: 3; padding: .5rem; }
.defs { position: absolute; width: 0; height: 0; }
.icon { width: 1rem; height: 1rem; flex: none; fill: none; stroke: currentColor; stroke-width: 1.4; stroke-linecap: round; stroke-linejoin: round; }
.workspace { display: grid; grid-template-columns: 14.5rem minmax(0, 1fr); grid-template-rows: 4rem 1fr; min-height: 100dvh; }
header, nav { background: var(--rail); border-right: 1px solid var(--line); position: sticky; }
header { top: 0; display: flex; align-items: center; padding-inline: 1.25rem; }
.name { font-weight: 650; font-size: 1rem; }
#menu, .mobile-clients { display: none; }
nav { top: 4rem; height: calc(100dvh - 4rem); padding: 0 .75rem; display: flex; flex-direction: column; overflow-y: auto; }
.search { display: flex; align-items: center; gap: .5rem; padding: 0 .55rem; background: var(--bg); color: var(--sub); border: 1px solid var(--line); border-radius: 6px; }
.search:focus-within { border-color: var(--accent); }
.search input { outline: none; min-width: 0; width: 100%; height: 2rem; font-size: .875rem; color: var(--ink); }
.search input::placeholder { color: var(--sub); opacity: 1; }
.search kbd { font: .8125rem "Public Sans", system-ui, sans-serif; white-space: nowrap; }
#pages { margin-block: 1.25rem; }
#pages a, footer a { display: flex; align-items: center; min-height: 2.25rem; gap: .625rem; padding: .25rem .625rem; border-radius: 5px; font-weight: 500; }
#pages a:hover, footer a:hover { background: var(--hover); }
#pages [aria-current] { background: var(--selected); font-weight: 630; }
#pages .icon, #pages h2, footer, #no-match { color: var(--sub); }
#pages h2 { margin: 1.65rem .625rem .4rem; font-size: .8125rem; font-weight: 500; }
#no-match { font-size: .875rem; margin: .5rem; }
footer { margin-top: auto; padding-block: .75rem; font-size: .875rem; }
footer a { justify-content: space-between; }
.langs { display: flex; gap: .25rem; }
.langs button { padding: .4rem .625rem; }
.langs [aria-pressed="true"] { color: var(--ink); font-weight: 630; }

main { grid-area: 1 / 2 / 3 / 3; width: 100%; max-width: 67rem; margin-inline: auto; padding: 2.25rem clamp(2rem, 4.6vw, 5rem) 4rem; min-width: 0; }
section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.25rem; }
.head, .account-action { display: flex; align-items: center; justify-content: space-between; gap: .5rem 1rem; flex-wrap: wrap; }
.head { min-height: 2.25rem; }
.head a, .links a, #retry, #agent-refresh, .import-account, .copy { display: inline-flex; align-items: center; justify-content: center; gap: .35rem; min-height: 2rem; font-size: .875rem; color: var(--sub); }
.head a:hover, .links a:hover { text-decoration: underline; text-underline-offset: .2em; }
#retry, #agent-refresh { padding-inline: .55rem; border-radius: 5px; }
#retry:hover, #agent-refresh:hover, .copy:hover { color: var(--ink); background: var(--hover); }
#retry:disabled { cursor: progress; }
#retry:disabled .icon { transform: rotate(180deg); }
#retry .icon { transition: transform .26s ease-out; }
.import-account, .import-account[href]:hover { background: var(--ink); color: var(--bg); border-radius: 6px; font-weight: 550; min-height: 2.3rem; padding: .35rem .9rem; }
.import-account[href]:hover { opacity: .85; }
.problem strong, .warn { color: var(--error); }
.problem p, .small, .note, #models-note, .rows p, .os dt { color: var(--sub); font-size: .875rem; }
.problem .cmd { margin-top: .5rem; }
.connection { display: grid; grid-template-columns: minmax(0, 1fr) minmax(23rem, 1fr); gap: clamp(1rem, 3vw, 3.5rem); align-items: center; }
.diagram { color: var(--ink); }
.bridge { display: block; width: 100%; height: auto; overflow: visible; fill: none; stroke: var(--ink); }
.cable { stroke-width: 1.3; }
.deck { stroke-width: 4; }
.truss, .water { stroke-width: 1.2; }
.water { stroke-linecap: round; }
.tower { fill: var(--ink); stroke-width: 1.5; }
.gap { stroke-width: 2; stroke-dasharray: 3 9; opacity: 0.6; }
.star { stroke-width: 1.5; transition: fill 400ms, stroke 400ms; }
.span { clip-path: inset(-2px 100% -2px 0); transition: clip-path 700ms cubic-bezier(0.16, 1, 0.3, 1); }
[data-state="ready"] .span,
[data-state="empty"] :is(.span-client, .span-backend),
[data-state="offline"] .span-client { clip-path: inset(-2px 0 -2px 0); }
[data-state="unreachable"] .tower, [data-state="offline"] .tower-backend { fill: none; }
[data-state="ready"] .star { fill: light-dark(#d52730, #ff6868); stroke: light-dark(#d52730, #ff6868); }
.services > div { display: grid; grid-template-columns: 6.4rem minmax(0, 1fr) auto; align-items: baseline; gap: .5rem; padding-block: .65rem; }
.services dt { font-weight: 500; }
.services dd { font-size: .875rem; color: var(--sub); overflow-wrap: anywhere; }
.services dd:last-child { text-align: right; color: var(--ink); }
#gateway-host, #backend-host { font: .8125rem var(--mono); }
.services a, .steps a, main p a { color: var(--accent); }
.services a:hover, .steps a:hover, main p a:hover { text-decoration: underline; }
#view-home:not([hidden]) + #view-models { margin-top: 2.5rem; }
#models-h[aria-level="1"] { font-size: 1.375rem; }
#view-models { gap: .75rem; }
#model-count { color: var(--sub); font-size: .9375rem; font-weight: 450; margin-left: .35rem; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; text-align: left; }
thead th { color: var(--sub); font-weight: 500; font-size: .8125rem; padding-bottom: .5rem; }
tr > :first-child { width: 30%; }
tr > :nth-child(2) { width: 42%; }
tbody tr { border-top: 1px solid var(--line); }
tbody tr:hover { background: var(--hover); }
tbody th, td { padding: .5rem .75rem .5rem 0; height: 2.8rem; overflow-wrap: anywhere; }
tbody th { font-weight: 500; }
td { font-size: .875rem; color: var(--sub); }
td code { font-size: .8125rem; }
.model-id { display: flex; align-items: center; gap: .35rem; }
.model-id button { opacity: .65; padding: .25rem; line-height: 1; }
.model-id button:hover, .model-id button:focus-visible { opacity: 1; }
.account-action { padding-block: .5rem 1.5rem; border-bottom: 1px solid var(--line); }
.part { display: grid; gap: .8rem; grid-template-columns: minmax(0, 1fr); }
.part + .part:has(h2) { margin-top: .5rem; padding-top: 1.5rem; border-top: 1px solid var(--line); }
.picks { display: flex; flex-wrap: wrap; gap: .875rem 1rem; }
.picks label { display: grid; gap: .35rem; font-size: .875rem; min-width: 0; }
.picks select { min-width: 0; max-width: 100%; border: 1px solid var(--edge); border-radius: 5px; background: var(--bg); height: 2.375rem; padding: .25rem .55rem; }
.checks { display: flex; flex-wrap: wrap; gap: .55rem 1.15rem; font-size: .875rem; }
.checks label { display: inline-flex; align-items: center; gap: .4rem; cursor: pointer; }
.checks input { width: 1rem; height: 1rem; accent-color: var(--accent); cursor: pointer; }
.cmd { display: flex; align-items: center; justify-content: space-between; gap: .5rem; padding: .45rem .5rem .45rem .875rem; background: var(--rail); border: 1px solid var(--line); border-radius: 6px; }
.cmd code { user-select: all; min-width: 0; }
.copy { flex: none; padding-inline: .55rem; border-radius: 4px; }
[data-done] { color: var(--accent); }
.steps { display: grid; gap: .875rem; padding-left: 1.4rem; }
.steps li { min-width: 0; padding-left: .2rem; }
.steps li::marker { color: var(--sub); }
.rows .row { display: grid; grid-template-columns: minmax(10rem, 1fr) minmax(0, 2.5fr); gap: .5rem 1.5rem; padding-block: 1rem; border-top: 1px solid var(--line); }
.rows p { margin-top: .5rem; }
.os { display: grid; gap: .65rem; }
.os dt { margin-bottom: .35rem; }
.links { list-style: none; display: flex; flex-wrap: wrap; gap: .5rem 1.5rem; }
@media (max-width: 64rem) {
  .workspace { grid-template-columns: 13rem minmax(0, 1fr); }
  main { padding-inline: 1.8rem; }
  .connection { grid-template-columns: 1fr; gap: .75rem; }
  .diagram { width: min(100%, 28rem); margin-inline: auto; }
  .services > div { padding-block: .35rem; }
  #view-home:not([hidden]) + #view-models { margin-top: 1.5rem; }
}
@media (max-width: 48rem) {
  .workspace { display: block; }
  header { position: static; gap: .5rem; padding: .35rem .75rem; border: 0; border-bottom: 1px solid var(--line); }
  #menu { display: grid; place-items: center; width: 2.75rem; height: 2.75rem; }
  #menu .icon { width: 1.25rem; height: 1.25rem; }
  nav { display: none; position: static; border: 0; height: auto; min-height: calc(100dvh - 3.5rem); padding-top: .875rem; }
  .workspace.open nav { display: flex; }
  .workspace.open main, #shortcut { display: none; }
  #pages { margin-block: .75rem; }
  #pages a, footer a, .langs button, .head a, .links a, #retry, .copy, .import-account { min-height: 2.75rem; }
  .services a { display: inline-flex; align-items: center; min-height: 2.75rem; }
  .model-id button { min-height: 2.75rem; min-width: 2.75rem; }
  #pages h2 { margin-top: .85rem; }
  main { padding: 1rem 1.25rem 2.5rem; }
  section { gap: 1rem; }
  .mobile-clients { display: block; }
  .mobile-clients a { display: block; text-align: center; line-height: 2.75rem; border: 1px solid var(--edge); border-radius: 6px; color: var(--ink); }
  .rows .row { grid-template-columns: minmax(0, 1fr); }
  .picks select, .search input { font-size: 1rem; height: 2.75rem; }
  .picks label { width: 100%; }
}
@media (max-width: 36rem) {
  main { padding-inline: 1rem; }
  h1, #models-h[aria-level="1"] { font-size: 1.1875rem; }
  .services > div { grid-template-columns: minmax(0, 1fr) auto; gap: 0 .5rem; }
  .services dd:last-child { grid-area: 1 / 2 / 3 / 3; align-self: center; max-width: 9rem; }
  table, tbody { display: block; }
  thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
  tbody tr { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 .5rem; padding-block: .4rem; }
  tbody tr > * { width: auto !important; padding: 0; height: auto; }
  tbody td:last-child { grid-area: 1 / 2; max-width: 10rem; align-self: center; text-align: right; font-size: .8125rem; }
  tbody td:nth-child(2) { grid-column: 1 / -1; }
  .model-id { justify-content: space-between; }
  .cmd { padding-inline: .65rem .25rem; }
  .cmd code { font-size: .8125rem; }
  .steps { padding-left: 1.15rem; }
}
@media (prefers-reduced-motion: reduce) {
  *, ::before, ::after { transition: none !important; }
}
`
