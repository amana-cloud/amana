import { Appearance, StyleSheet } from 'react-native';

/**
 * Amana's look: a soft off-white canvas, near-black ink, hairline grey lines, soft tints of colour,
 * and Amana's violet kept for what is current and the main action. At night the same roles on a
 * near-black canvas, the violet lightened to be read on it.
 */
const light = {
  /** Behind the app; the canvas of the calendar, Timu and the settings. */
  screen: '#f0edf8',
  canvas: '#f7f6f9',
  /** Cards, sheets, fields, bars: what sits on the canvas. */
  card: '#ffffff',
  /** A surface a step off the card: pressed rows, pills, quiet buttons, the top bar. */
  fill: '#f1eff5',
  tint: '#f2eefb',
  ink: '#1d1a26',
  text: '#332e41',
  soft: '#4a4558',
  subtle: '#5d5670',
  muted: '#8a8597',
  faint: '#b9b5c2',
  line: '#ebe9ef',
  /** A firmer line: around fields and chips. */
  edge: '#dfd8ec',
  /** Amana's violet as a fill, white on it. */
  accent: '#6142b6',
  /** Amana's violet as text and icons on the canvas or a card. */
  accentText: '#6142b6',
  accentSoft: '#ece6fa',
  onAccent: '#ffffff',
  now: '#e5484d',
  danger: '#a32d43',
  dangerSoft: '#fbe9ec',
  success: '#1f7a4a',
  successSoft: '#dcefe7',
  warning: '#8a5a12',
  warningSoft: '#fbe6d8',
  /** A starred message's star. */
  star: '#c27a00',
  backdrop: 'rgba(25,18,42,0.38)',
  shadow: '#2c1d5c',
  /** The toast: dark on a light app, light on a dark one. */
  inverse: '#2c2540',
  onInverse: '#ffffff',
  inverseAccent: '#d7c8ff',
  /** The welcome card's sky, behind the Timu sunrise. */
  sky: '#bdeacf',
  skyInk: '#142f31',
  /** Avatars: a tint and its ink each. */
  avatars: [
    ['#eee8ff', '#5a389e'],
    ['#e0efe9', '#27654e'],
    ['#ffe7dc', '#91492a'],
    ['#e2edf9', '#386089'],
    ['#f6e2eb', '#883c60'],
  ] as [string, string][],
};

type Palette = typeof light;

const dark: Palette = {
  screen: '#121117',
  canvas: '#121117',
  card: '#1c1a23',
  fill: '#26232f',
  tint: '#1c1a23',
  ink: '#eceaf2',
  text: '#d9d5e3',
  soft: '#c1bccd',
  subtle: '#a9a3b8',
  muted: '#8f899e',
  faint: '#5d586a',
  line: '#2b2833',
  edge: '#3a3646',
  accent: '#7656d6',
  accentText: '#b9a6ff',
  accentSoft: '#2d2547',
  onAccent: '#ffffff',
  now: '#ff6b6f',
  danger: '#ff8fa3',
  dangerSoft: '#3b1d26',
  success: '#6fd39c',
  successSoft: '#173528',
  warning: '#f0b24a',
  warningSoft: '#3a2a17',
  star: '#f0b24a',
  backdrop: 'rgba(0,0,0,0.6)',
  shadow: '#000000',
  inverse: '#e9e5f2',
  onInverse: '#1d1a26',
  inverseAccent: '#5a3fb0',
  // The sunrise's own green: the picture is drawn on it.
  sky: '#bdeacf',
  skyInk: '#142f31',
  avatars: [
    ['#33285a', '#cbbcff'],
    ['#1d3a30', '#8fd8b5'],
    ['#45291c', '#f3b597'],
    ['#1d3148', '#9cc3ef'],
    ['#432235', '#efa6c8'],
  ],
};

/** What the person chose: the phone's own, or one always. */
export type ThemeChoice = 'system' | 'light' | 'dark';
export type Scheme = 'light' | 'dark';

let scheme: Scheme = Appearance.getColorScheme() === 'dark' ? 'dark' : 'light';

/** The colours in use: read at render, so a component drawn again takes the scheme's. */
export const c: Palette = { ...light, ...(scheme === 'dark' ? dark : {}) };

export const currentScheme = () => scheme;

/** The scheme a choice means now: the phone's when it follows it. */
export const schemeOf = (choice: ThemeChoice): Scheme =>
  choice === 'system' ? (Appearance.getColorScheme() === 'dark' ? 'dark' : 'light') : choice;

/** Switches the colours; what is on screen takes them when drawn again (the app is, at once). */
export function applyScheme(next: Scheme) {
  scheme = next;
  Object.assign(c, next === 'dark' ? dark : light);
}

/**
 * Styles made from the colours, once per scheme: `styles.row` reads those of the scheme in use, so
 * a module's styles follow it as `c` does.
 */
type Styles = Parameters<typeof StyleSheet.create>[0];

export function themed<S extends Styles>(make: () => S & Styles): Readonly<S> {
  const made: Partial<Record<Scheme, Readonly<S>>> = {};
  return new Proxy({} as Readonly<S>, {
    get(_, key) {
      const styles = made[scheme] ?? StyleSheet.create(make());
      made[scheme] = styles as Readonly<S>;
      return styles[key as keyof S];
    },
  });
}
