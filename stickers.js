// Lens sticker pack: 64 original vector stickers, drawn for Lens. Each one is a
// small SVG string; the editor turns it into an image once and draws it at any
// size, so stickers stay sharp on full-resolution exports.
const K = '#1d1d1f'; // ink outline
const svg = (body, w = 100, h = 100) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w * 4}" height="${h * 4}">${body}</svg>`;
const st = (w = 4) => `stroke="${K}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"`;

// ---------- faces ----------
const face = (inner, fill = '#ffd23f') => svg(`<circle cx="50" cy="50" r="44" fill="${fill}" ${st(4)}/><ellipse cx="38" cy="30" rx="14" ry="7" fill="#fff" opacity=".35" transform="rotate(-25 38 30)"/>${inner}`);
const eyes = `<circle cx="36" cy="42" r="5" fill="${K}"/><circle cx="64" cy="42" r="5" fill="${K}"/>`;
const heartPath = (cx, cy, s, fill, extra = '') => `<path transform="translate(${cx} ${cy}) scale(${s})" d="M0 6C-4-2-14-2-14 6c0 7 9 12 14 16 5-4 14-9 14-16 0-8-10-8-14 0z" fill="${fill}" ${extra}/>`;
const starPath = (cx, cy, r, fill, extra = '', n = 5, k = 0.45) => {
  let d = '';
  for (let i = 0; i < n * 2; i++) { const a = -Math.PI / 2 + (i * Math.PI) / n, rr = i % 2 ? r * k : r; d += `${i ? 'L' : 'M'}${(cx + Math.cos(a) * rr).toFixed(1)} ${(cy + Math.sin(a) * rr).toFixed(1)}`; }
  return `<path d="${d}Z" fill="${fill}" ${extra}/>`;
};
const sparkle = (cx, cy, r, fill, extra = '') => `<path d="M${cx} ${cy - r}C${cx + r * 0.12} ${cy - r * 0.12} ${cx + r * 0.12} ${cy - r * 0.12} ${cx + r} ${cy}C${cx + r * 0.12} ${cy + r * 0.12} ${cx + r * 0.12} ${cy + r * 0.12} ${cx} ${cy + r}C${cx - r * 0.12} ${cy + r * 0.12} ${cx - r * 0.12} ${cy + r * 0.12} ${cx - r} ${cy}C${cx - r * 0.12} ${cy - r * 0.12} ${cx - r * 0.12} ${cy - r * 0.12} ${cx} ${cy - r}Z" fill="${fill}" ${extra}/>`;

const FACES = {
  smile: face(`${eyes}<path d="M32 60q18 16 36 0" fill="none" ${st(5)}/>`),
  grin: face(`${eyes}<path d="M28 56h44q-4 22-22 22T28 56z" fill="#fff" ${st(4)}/><path d="M30 64h40" ${st(3)}/>`),
  wink: face(`<circle cx="36" cy="42" r="5" fill="${K}"/><path d="M57 43q7-7 14 0" fill="none" ${st(4)}/><path d="M34 62q16 12 32 0" fill="none" ${st(5)}/>`),
  love: face(`${heartPath(36, 38, 0.6, '#ff3b5c', st(2.5))}${heartPath(64, 38, 0.6, '#ff3b5c', st(2.5))}<path d="M34 62q16 14 32 0" fill="none" ${st(5)}/>`),
  cool: face(`<path d="M18 38h64l-3 6q-2 12-14 12t-13-12h-4q-1 12-13 12T21 44z" fill="${K}"/><path d="M28 40l6 6M62 40l6 6" stroke="#fff" stroke-width="2.5" stroke-linecap="round" opacity=".7"/><path d="M38 66q12 8 24 0" fill="none" ${st(5)}/>`),
  laugh: face(`<path d="M29 44q7-9 14 0M57 44q7-9 14 0" fill="none" ${st(4)}/><path d="M28 56h44q-4 22-22 22T28 56z" fill="#c2273d" ${st(4)}/><path d="M18 48q-6 10 0 16 6-6 0-16zM82 48q-6 10 0 16 6-6 0-16z" fill="#5ac8fa" ${st(2.5)}/>`),
  wow: face(`<circle cx="36" cy="40" r="6" fill="${K}"/><circle cx="64" cy="40" r="6" fill="${K}"/><ellipse cx="50" cy="66" rx="9" ry="11" fill="${K}"/>`),
  sleepy: face(`<path d="M29 44q7 6 14 0M57 44q7 6 14 0" fill="none" ${st(4)}/><path d="M42 66h16" ${st(5)}/><text x="70" y="24" font-family="Arial Rounded MT Bold, Arial, sans-serif" font-weight="900" font-size="20" fill="#5e5ce6" stroke="#fff" stroke-width="1">z</text><text x="82" y="12" font-family="Arial, sans-serif" font-weight="900" font-size="14" fill="#5e5ce6">z</text>`),
  kiss: face(`${eyes}<path d="M46 58q10 2 2 8 8 4-2 8" fill="none" ${st(4)}/>${heartPath(74, 62, 0.45, '#ff3b5c', st(2))}`),
  silly: face(`<circle cx="36" cy="42" r="5" fill="${K}"/><path d="M57 43q7-7 14 0" fill="none" ${st(4)}/><path d="M32 58q18 12 36 0" fill="none" ${st(4)}/><path d="M46 63v10q4 8 8 0V63" fill="#ff6b8a" ${st(3)}/>`),
  starry: face(`${starPath(36, 40, 10, '#ff9f0a', st(2))}${starPath(64, 40, 10, '#ff9f0a', st(2))}<path d="M30 58q20 22 40 0z" fill="#fff" ${st(4)}/>`),
  sad: face(`${eyes}<path d="M36 70q14-12 28 0" fill="none" ${st(5)}/><path d="M66 50q-5 9 0 13 5-4 0-13z" fill="#5ac8fa" ${st(2)}/>`, '#ffd23f'),
};

// ---------- hearts & stars ----------
const LOVE = {
  heart: svg(heartPath(50, 36, 3.1, '#ff2d55', st(1.4)) + `<path d="M28 34q2-10 12-10" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" opacity=".6"/>`),
  heartPink: svg(heartPath(50, 36, 3.1, '#ff8fb1', st(1.4)) + sparkle(78, 22, 9, '#fff', st(2))),
  heartLine: svg(`<path d="M50 30C38 6 6 10 8 36c2 22 30 38 42 50 12-12 40-28 42-50 2-26-30-30-42-6z" fill="none" stroke="#ff2d55" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>`),
  hearts: svg(heartPath(38, 40, 2.1, '#ff2d55', st(1.8)) + heartPath(70, 26, 1.3, '#ff8fb1', st(2.6)) + heartPath(74, 68, 0.9, '#ffd23f', st(3.4))),
  heartBroken: svg(heartPath(50, 36, 3.1, '#ff453a', st(1.4)) + `<path d="M50 34l-6 14 10 8-8 14 4 12" fill="none" stroke="#fff" stroke-width="5" stroke-linejoin="round"/>`),
  heartWings: svg(`<path d="M28 44q-22-10-26 4 8 2 12 0-6 8 2 12 6-4 12-10z" fill="#fff" ${st(3)}/><path d="M72 44q22-10 26 4-8 2-12 0 6 8-2 12-6-4-12-10z" fill="#fff" ${st(3)}/>` + heartPath(50, 38, 2, '#ff2d55', st(2))),
  star: svg(starPath(50, 52, 44, '#ffd23f', st(4)) + `<path d="M36 38l6-8" stroke="#fff" stroke-width="5" stroke-linecap="round" opacity=".7"/>`),
  starLine: svg(starPath(50, 52, 42, 'none', `stroke="#ff9f0a" stroke-width="7" stroke-linejoin="round"`)),
  shooting: svg(`<path d="M10 82L52 48M18 92l38-30M4 66l40-28" stroke="#ffd23f" stroke-width="6" stroke-linecap="round" opacity=".8"/>` + starPath(66, 36, 28, '#ffd23f', st(3.5)), 100, 100),
  sparkle: svg(sparkle(50, 50, 44, '#fff', st(3.5)) + sparkle(50, 50, 18, '#ffd23f')),
  sparkles: svg(sparkle(40, 56, 30, '#ffd23f', st(3)) + sparkle(76, 26, 16, '#ffd23f', st(3)) + sparkle(78, 76, 10, '#ffd23f', st(2.5))),
  burst: svg(starPath(50, 50, 46, '#ff3b30', st(3.5), 12, 0.72) + starPath(50, 50, 28, '#ffd23f', '', 12, 0.7)),
};

// ---------- doodles ----------
const DOODLES = {
  squiggle: svg(`<path d="M6 52q10-26 22 0t22 0 22 0 22 0" fill="none" stroke="#5e5ce6" stroke-width="8" stroke-linecap="round"/>`),
  swirl: svg(`<path d="M50 50a5 5 0 1 1 6 6 12 12 0 1 1-18-14 20 20 0 1 1 26 28 30 30 0 1 1-34-44" fill="none" stroke="#ff375f" stroke-width="6" stroke-linecap="round"/>`),
  scribble: svg(`<path d="M18 52c0-24 66-30 68-6 2 22-60 30-70 10C8 36 50 18 78 26" fill="none" stroke="#ff3b30" stroke-width="5" stroke-linecap="round"/>`),
  underline: svg(`<path d="M6 40q46-10 88-4M14 58q34-8 70-2" fill="none" stroke="#ffd23f" stroke-width="10" stroke-linecap="round"/>`, 100, 80),
  crown: svg(`<path d="M12 74l-4-46 22 20 20-30 20 30 22-20-4 46z" fill="#ffcc00" ${st(4)}/><path d="M14 74h72v10H14z" fill="#ff9f0a" ${st(4)}/><circle cx="50" cy="56" r="6" fill="#ff2d55" ${st(2.5)}/>`),
  sun: svg(`${Array.from({ length: 12 }, (_, i) => `<path d="M50 50L${(50 + Math.cos((i * Math.PI) / 6) * 46).toFixed(1)} ${(50 + Math.sin((i * Math.PI) / 6) * 46).toFixed(1)}" stroke="#ff9f0a" stroke-width="7" stroke-linecap="round"/>`).join('')}<circle cx="50" cy="50" r="24" fill="#ffd23f" ${st(4)}/><path d="M42 50q8 8 16 0" fill="none" ${st(3)}/><circle cx="43" cy="44" r="2.5" fill="${K}"/><circle cx="57" cy="44" r="2.5" fill="${K}"/>`),
  moon: svg(`<path d="M62 8a42 42 0 1 0 30 58A34 34 0 0 1 62 8z" fill="#ffe27a" ${st(4)}/>${sparkle(30, 26, 9, '#fff')}${sparkle(82, 18, 6, '#fff')}`),
  cloud: svg(`<path d="M24 74a16 16 0 0 1 0-32 22 22 0 0 1 42-6 18 18 0 0 1 12 38z" fill="#fff" ${st(4)}/><path d="M36 60q6 5 12 0" fill="none" ${st(3)}/>`),
  flower: svg(`${Array.from({ length: 6 }, (_, i) => `<ellipse cx="50" cy="26" rx="14" ry="20" fill="#ff8fb1" ${st(3)} transform="rotate(${i * 60} 50 50)"/>`).join('')}<circle cx="50" cy="50" r="14" fill="#ffd23f" ${st(3.5)}/>`),
  bolt: svg(`<path d="M58 4L18 56h24l-8 40 44-56H52z" fill="#ffd23f" ${st(4)}/>`),
  rainbow: svg(`<path d="M8 78a42 42 0 0 1 84 0" fill="none" stroke="#ff3b30" stroke-width="9"/><path d="M18 78a32 32 0 0 1 64 0" fill="none" stroke="#ff9f0a" stroke-width="9"/><path d="M28 78a22 22 0 0 1 44 0" fill="none" stroke="#34c759" stroke-width="9"/><path d="M38 78a12 12 0 0 1 24 0" fill="none" stroke="#5e5ce6" stroke-width="9"/><path d="M2 80q8-10 18-2 10-8 16 2z M64 80q8-10 18-2 10-8 16 2z" fill="#fff" ${st(3)}/>`),
  notes: svg(`<path d="M34 72V22l44-10v50" fill="none" ${st(5)}/><path d="M34 22l44-10v10l-44 10z" fill="${K}"/><ellipse cx="26" cy="74" rx="10" ry="8" fill="#5e5ce6" ${st(4)}/><ellipse cx="70" cy="64" rx="10" ry="8" fill="#5e5ce6" ${st(4)}/>`),
  speech: svg(`<path d="M14 18h72a8 8 0 0 1 8 8v34a8 8 0 0 1-8 8H44L24 86l4-18H14a8 8 0 0 1-8-8V26a8 8 0 0 1 8-8z" fill="#fff" ${st(4)}/><circle cx="32" cy="43" r="5" fill="${K}"/><circle cx="50" cy="43" r="5" fill="${K}"/><circle cx="68" cy="43" r="5" fill="${K}"/>`),
  drop: svg(`<path d="M50 6C36 30 22 46 22 62a28 28 0 0 0 56 0C78 46 64 30 50 6z" fill="#5ac8fa" ${st(4)}/><path d="M36 60q0 12 10 16" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round"/>`),
};

// ---------- arrows ----------
const ARROWS = {
  arrow: svg(`<path d="M8 32h86M74 12l22 20-22 20" fill="none" stroke="#fff" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>`, 104, 64),
  arrowCurve: svg(`<path d="M10 64q30-56 78-28" fill="none" stroke="#ffd23f" stroke-width="7" stroke-linecap="round"/><path d="M70 22l20 14-22 10" fill="none" stroke="#ffd23f" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>`, 100, 80),
  arrowLoop: svg(`<path d="M6 62c22 0 34-10 30-26s-22-10-18 6 30 26 64 14" fill="none" stroke="#ff375f" stroke-width="6" stroke-linecap="round"/><path d="M72 46l14 10-16 8" fill="none" stroke="#ff375f" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>`, 100, 80),
  arrowDouble: svg(`<path d="M14 32h76M30 14L12 32l18 18M74 14l18 18-18 18" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>`, 104, 64),
  arrowZig: svg(`<path d="M6 70l18-22 14 14 18-26 14 12 18-26" fill="none" stroke="#34c759" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/><path d="M72 18l16 4-2 16" fill="none" stroke="#34c759" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>`, 100, 80),
  arrowDown: svg(`<path d="M30 6q34 20 20 64" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round"/><path d="M34 58l16 18 14-20" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>`, 80, 84),
  arrowCircle: svg(`<path d="M80 50a30 30 0 1 1-10-22" fill="none" stroke="#5ac8fa" stroke-width="8" stroke-linecap="round"/><path d="M58 22l14 6-2 16" fill="none" stroke="#5ac8fa" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>`),
  arrowBlock: svg(`<path d="M6 22h52V6l38 30-38 30V50H6z" fill="#ff9f0a" ${st(4)}/>`, 100, 72),
};

// ---------- tape ----------
const tape = (fill, pattern = '') => svg(`<defs><clipPath id="t"><path d="M6 8l4 4-3 4 4 4-3 4 4 4-3 4 4 4-4 4h148l-4-4 3-4-4-4 3-4-4-4 3-4-4-4 4-4z"/></clipPath></defs><g clip-path="url(#t)" opacity=".86"><rect width="160" height="56" fill="${fill}"/>${pattern}</g>`, 160, 56);
const TAPE = {
  tapeCream: tape('#f3e7c9', '<rect y="0" width="160" height="6" fill="#fff" opacity=".4"/>'),
  tapePink: tape('#ffb3c7', Array.from({ length: 12 }, (_, i) => `<circle cx="${8 + i * 14}" cy="${i % 2 ? 18 : 36}" r="3" fill="#fff" opacity=".8"/>`).join('')),
  tapeMint: tape('#a8e6cf', Array.from({ length: 14 }, (_, i) => `<path d="M${i * 14 - 20} 56l28-56" stroke="#fff" stroke-width="5" opacity=".55"/>`).join('')),
  tapeBlue: tape('#9ecbff', '<path d="M0 18h160M0 38h160" stroke="#fff" stroke-width="4" opacity=".7"/>'),
  tapeGrid: tape('#ffe08a', Array.from({ length: 12 }, (_, i) => `<path d="M${i * 14} 0v56" stroke="#e0a800" stroke-width="1.2" opacity=".6"/>`).join('') + '<path d="M0 14h160M0 28h160M0 42h160" stroke="#e0a800" stroke-width="1.2" opacity=".6"/>'),
  tapeKraft: tape('#c69c6d', Array.from({ length: 40 }, (_, i) => `<path d="M${(i * 37) % 160} ${(i * 23) % 56}h${4 + (i % 5)}" stroke="#8a643c" stroke-width="1" opacity=".5"/>`).join('')),
};

// ---------- labels ----------
const FONT = `font-family="Arial Black, Arial Rounded MT Bold, Helvetica Neue, Arial, sans-serif" font-weight="900"`;
// Text is squeezed to fit its shape whatever font the phone substitutes.
const label = (shape, text, ink = '#fff', size = 26, room = 112, cx = 80, w = 160, h = 70) => {
  const fit = Math.min(room, text.length * size * 0.72);
  return svg(`${shape}<text x="${cx}" y="${h / 2 + size * 0.36}" text-anchor="middle" ${FONT} font-size="${size}" fill="${ink}" textLength="${fit.toFixed(0)}" lengthAdjust="spacingAndGlyphs">${text}</text>`, w, h);
};
const pill = (fill, w = 160, h = 70) => `<rect x="4" y="6" width="${w - 8}" height="${h - 12}" rx="${(h - 12) / 2}" fill="${fill}" ${st(4)}/>`;
const ribbon = fill => `<path d="M4 20h20l-8 14 8 14H4zM156 20h-20l8 14-8 14h20z" fill="${fill}" ${st(3)} opacity=".8"/><rect x="18" y="12" width="124" height="44" rx="4" fill="${fill}" ${st(4)}/>`;
const tag = fill => `<path d="M30 6h122a4 4 0 0 1 4 4v50a4 4 0 0 1-4 4H30L6 35z" fill="${fill}" ${st(4)}/><circle cx="30" cy="35" r="5" fill="#fff" ${st(3)}/>`;
const ticket = fill => `<path d="M8 8h144v18a9 9 0 0 0 0 18v18H8V44a9 9 0 0 0 0-18z" fill="${fill}" ${st(4)}/><path d="M40 12v46" stroke="#fff" stroke-width="2.5" stroke-dasharray="4 4"/>`;
const LABELS = {
  wowBurst: svg(starPath(50, 50, 47, '#ffd23f', st(4), 14, 0.74) + `<text x="50" y="60" text-anchor="middle" ${FONT} font-size="28" fill="#ff2d55" stroke="${K}" stroke-width="1.5" textLength="62" lengthAdjust="spacingAndGlyphs">WOW</text>`),
  omg: label(pill('#ff2d55'), 'OMG!', '#fff', 28, 104),
  yay: label(pill('#34c759'), 'YAY!', '#fff', 28, 104),
  loveIt: label(ribbon('#ff6b8a'), 'LOVE IT', '#fff', 22, 100),
  newTag: label(tag('#ffd23f'), 'NEW', K, 26, 80, 88),
  bestDay: label(ribbon('#5e5ce6'), 'BEST DAY', '#fff', 20, 104),
  hello: label(pill('#fff'), 'hello!', '#ff375f', 28, 108),
  soCool: label(ticket('#5ac8fa'), 'SO COOL', '#fff', 20, 96, 92),
  vibes: label(pill('#1d1d1f'), 'GOOD VIBES', '#ffd23f', 19, 124),
  summer: label(ribbon('#ff9f0a'), 'SUMMER', '#fff', 22, 100),
  today: label(tag('#fff'), 'TODAY', K, 24, 92, 88),
  noFilter: label(ticket('#ff3b30'), 'NO FILTER', '#fff', 18, 100, 92),
};

export const STICKER_CATS = [
  ['faces', 'Faces', FACES], ['love', 'Love & stars', LOVE], ['doodles', 'Doodles', DOODLES],
  ['arrows', 'Arrows', ARROWS], ['tape', 'Tape', TAPE], ['labels', 'Labels', LABELS],
];
export const STICKERS = Object.fromEntries(STICKER_CATS.flatMap(([, , set]) => Object.entries(set)));
export const STICKER_COUNT = Object.keys(STICKERS).length;
