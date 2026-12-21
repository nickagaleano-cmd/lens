// Text fonts, bundled with the app (open licences: SIL OFL 1.1, or Apache 2.0
// for Permanent Marker and Special Elite) so text works offline.
const DIR = new URL('./', import.meta.url).href;

export const FONTS = [
  { id: 'archivoblack', name: 'Bold', family: 'Lens Archivo Black', weight: 400 },
  { id: 'nunito', name: 'Rounded', family: 'Lens Nunito', weight: 800 },
  { id: 'bebasneue', name: 'Tall', family: 'Lens Bebas Neue', weight: 400 },
  { id: 'playfairdisplay', name: 'Elegant', family: 'Lens Playfair Display', weight: 700, style: 'italic' },
  { id: 'abrilfatface', name: 'Fashion', family: 'Lens Abril Fatface', weight: 400 },
  { id: 'pacifico', name: 'Script', family: 'Lens Pacifico', weight: 400 },
  { id: 'lobster', name: 'Retro', family: 'Lens Lobster', weight: 400 },
  { id: 'caveat', name: 'Handwritten', family: 'Lens Caveat', weight: 700 },
  { id: 'permanentmarker', name: 'Marker', family: 'Lens Permanent Marker', weight: 400 },
  { id: 'righteous', name: 'Groovy', family: 'Lens Righteous', weight: 400 },
  { id: 'monoton', name: 'Neon', family: 'Lens Monoton', weight: 400 },
  { id: 'specialelite', name: 'Typewriter', family: 'Lens Special Elite', weight: 400 },
  { id: 'spacemono', name: 'Mono', family: 'Lens Space Mono', weight: 700 },
];
export const fontById = id => FONTS.find(f => f.id === id) || FONTS[0];
export const fontCss = (id, px) => { const f = fontById(id); return `${f.style || 'normal'} ${f.weight} ${px}px "${f.family}", system-ui, sans-serif`; };

const loading = new Map();
export function loadFont(id) {
  const f = fontById(id);
  if (!loading.has(f.id)) {
    const face = new FontFace(f.family, `url(${DIR}${f.id}.woff2)`, { weight: String(f.weight), style: f.style || 'normal' });
    loading.set(f.id, face.load().then(ff => { document.fonts.add(ff); return true; }).catch(() => false));
  }
  return loading.get(f.id);
}
export const fontReady = id => loading.has(fontById(id).id) && document.fonts.check(fontCss(id, 20));
export const loadAllFonts = () => Promise.all(FONTS.map(f => loadFont(f.id)));
