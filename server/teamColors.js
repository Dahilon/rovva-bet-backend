import sharp from 'sharp';

export const DEFAULT_TEAM_COLORS = Object.freeze({ home: '#4168F7', away: '#EF4765' });
const HEX = /^#[0-9a-fA-F]{6}$/;
export const validColor = value => typeof value === 'string' && HEX.test(value);

function similarColors(left, right) {
  if (!validColor(left) || !validColor(right)) return false;
  const channels = color => [1, 3, 5].map(offset => parseInt(color.slice(offset, offset + 2), 16));
  const a = channels(left), b = channels(right);
  const distance = Math.hypot(...a.map((value, index) => value - b[index]));
  const hueA = hsl(...a.map(value => value / 255)).hue;
  const hueB = hsl(...b.map(value => value / 255)).hue;
  const hueGap = Math.min(Math.abs(hueA - hueB), 360 - Math.abs(hueA - hueB));
  return distance < 90 || (hueGap < 24 && distance < 155);
}

function hsl(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
  const light = (max + min) / 2;
  const saturation = delta ? delta / (1 - Math.abs(2 * light - 1)) : 0;
  let hue = 0;
  if (delta) {
    if (max === r) hue = ((g - b) / delta) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
    hue = (hue * 60 + 360) % 360;
  }
  return { hue, saturation, light };
}

function colorFromHsl(hue, saturation, light) {
  const chroma = (1 - Math.abs(2 * light - 1)) * saturation;
  const x = chroma * (1 - Math.abs((hue / 60) % 2 - 1));
  const [r, g, b] = hue < 60 ? [chroma, x, 0] : hue < 120 ? [x, chroma, 0] : hue < 180 ? [0, chroma, x] : hue < 240 ? [0, x, chroma] : hue < 300 ? [x, 0, chroma] : [chroma, 0, x];
  const offset = light - chroma / 2;
  return `#${[r, g, b].map(channel => Math.round((channel + offset) * 255).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

// Quantize hue, not exact RGB: antialiasing and logo gradients should vote for the same color.
export async function extractTeamColors(bytes) {
  const { data, info } = await sharp(bytes, { limitInputPixels: 16_000_000 })
    .resize(80, 80, { fit: 'inside', withoutEnlargement: true })
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const buckets = new Map();
  for (let index = 0; index < data.length; index += info.channels) {
    const alpha = data[index + 3];
    if (alpha < 180) continue;
    const { hue, saturation, light } = hsl(data[index] / 255, data[index + 1] / 255, data[index + 2] / 255);
    if (saturation < 0.28 || light < 0.1 || light > 0.87) continue;
    const bucket = Math.floor(hue / 20);
    const weight = (alpha / 255) * (0.5 + saturation);
    const previous = buckets.get(bucket) || { weight: 0, hueX: 0, hueY: 0, saturation: 0 };
    previous.weight += weight;
    previous.hueX += Math.cos(hue * Math.PI / 180) * weight;
    previous.hueY += Math.sin(hue * Math.PI / 180) * weight;
    previous.saturation += saturation * weight;
    buckets.set(bucket, previous);
  }
  const ranked = [...buckets.values()].sort((a, b) => b.weight - a.weight);
  const palette = ranked.slice(0, 2).map(bucket => {
    const hue = (Math.atan2(bucket.hueY, bucket.hueX) * 180 / Math.PI + 360) % 360;
    return colorFromHsl(hue, Math.min(0.85, Math.max(0.58, bucket.saturation / bucket.weight)), 0.53);
  });
  return palette.length ? { primary: palette[0], secondary: palette[1] || null, method: 'logo-extracted-v1' } : null;
}

export function eventTeamColors(home, away) {
  const colors = { home: validColor(home?.primary) ? home.primary : DEFAULT_TEAM_COLORS.home,
    away: validColor(away?.primary) ? away.primary : DEFAULT_TEAM_COLORS.away };
  if (similarColors(colors.home, colors.away)) {
    if (validColor(away?.secondary) && !similarColors(away.secondary, colors.home)) colors.away = away.secondary;
    else colors.away = similarColors(DEFAULT_TEAM_COLORS.away, colors.home) ? DEFAULT_TEAM_COLORS.home : DEFAULT_TEAM_COLORS.away;
  }
  return colors;
}
