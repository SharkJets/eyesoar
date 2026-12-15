// Missing-chunk codes: when only a few chunks are missing, the receiver shows them as words
// ("coyote-blue-angus") that a person can type into the sender, which then loops only those chunks.
// First word: a check byte from the file id (catches a code for the wrong file).
// Then each missing chunk index in base 256: one word when the file has <= 256 chunks, two up to 65536.
// Every word has a unique first 3 letters, so typing "coy blu ang" works too.
export const WORDS = [
  'coyote', 'blue', 'angus', 'amber', 'apple', 'arrow', 'aspen', 'atlas', 'badger', 'bagel', 'bamboo', 'banjo',
  'barn', 'basil', 'beacon', 'beetle', 'berry', 'birch', 'bison', 'black', 'blossom', 'boat', 'bonsai', 'brick',
  'brown', 'buffalo', 'bugle', 'butter', 'cabin', 'cactus', 'camel', 'candle', 'carbon', 'cedar', 'cello', 'chalk',
  'cherry', 'chili', 'cider', 'cinnamon', 'citrus', 'clam', 'cloud', 'cobalt', 'cocoa', 'comet', 'copper', 'coral',
  'cotton', 'cougar', 'crane', 'cricket', 'crow', 'crystal', 'cuckoo', 'cumin', 'cupcake', 'dahlia', 'daisy', 'dawn',
  'deer', 'delta', 'denim', 'desert', 'diamond', 'dingo', 'dolphin', 'donkey', 'dove', 'dragon', 'drum', 'duck',
  'dune', 'eagle', 'echo', 'eclipse', 'eel', 'elk', 'elm', 'ember', 'emerald', 'engine', 'falcon', 'fennel', 'fern',
  'fig', 'finch', 'fire', 'fjord', 'flame', 'flint', 'flute', 'fog', 'forest', 'fossil', 'fox', 'frog', 'fudge',
  'galaxy', 'garnet', 'gecko', 'geyser', 'ginger', 'giraffe', 'glacier', 'goat', 'gold', 'goose', 'granite', 'green',
  'guitar', 'gull', 'hammer', 'harbor', 'hawk', 'hazel', 'heron', 'hickory', 'hippo', 'honey', 'hornet', 'husky',
  'ice', 'igloo', 'indigo', 'iris', 'iron', 'ivory', 'jade', 'jaguar', 'jasmine', 'jelly', 'jet', 'juniper', 'kale',
  'kangaroo', 'kayak', 'kelp', 'kettle', 'kiwi', 'koala', 'lagoon', 'lake', 'lamp', 'lantern', 'lark', 'lava',
  'lemon', 'leopard', 'lilac', 'lime', 'linen', 'lion', 'lizard', 'llama', 'lobster', 'lotus', 'lunar', 'lynx',
  'magnet', 'mango', 'maple', 'marble', 'meadow', 'melon', 'mesa', 'meteor', 'milk', 'mint', 'mole', 'monkey',
  'moose', 'moss', 'moth', 'mountain', 'mule', 'mustard', 'nectar', 'nest', 'nickel', 'night', 'noodle', 'nutmeg',
  'oak', 'oasis', 'ocean', 'olive', 'onion', 'opal', 'orange', 'orbit', 'orchid', 'otter', 'owl', 'oyster', 'panda',
  'papaya', 'parrot', 'peach', 'pebble', 'pecan', 'pelican', 'pepper', 'piano', 'pine', 'plum', 'polar', 'pony',
  'poppy', 'prairie', 'puffin', 'pumpkin', 'quail', 'quill', 'rabbit', 'raccoon', 'radish', 'rain', 'raven', 'reef',
  'rhino', 'ribbon', 'river', 'robin', 'rocket', 'rose', 'ruby', 'rust', 'saffron', 'sage', 'salmon', 'sand',
  'saturn', 'scarlet', 'seal', 'shark', 'sheep', 'silver', 'sky', 'slate', 'sloth', 'snow', 'sparrow', 'spruce',
  'squid', 'star', 'stone', 'sugar', 'summit', 'sun', 'swan', 'tango', 'teal', 'tiger', 'timber', 'toast',
];
export const MAX_CODE_MISSING = 8; // more than this and the code gets too long to type

const BY_PREFIX = new Map(WORDS.map((w, i) => [w.slice(0, 3), i]));
const wordsPer = (n: number) => (n <= 256 ? 1 : 2);
const checkByte = (id: string) => parseInt(id.slice(0, 2), 16);

/** The code for the chunks still missing, or null when there are none or too many to type. */
export function missingCode(id: string, n: number, have: (k: number) => boolean): string | null {
  if (!id || n < 1 || n > 65536) return null;
  const missing: number[] = [];
  for (let k = 0; k < n; k++) if (!have(k) && missing.push(k) > MAX_CODE_MISSING) return null;
  if (!missing.length) return null;
  const per = wordsPer(n);
  const out = [WORDS[checkByte(id)]];
  for (const k of missing) out.push(...(per === 1 ? [WORDS[k]] : [WORDS[k >> 8], WORDS[k & 255]]));
  return out.join('-');
}

/** Missing chunk indices from a typed code, or an error message a person can act on. */
export function readCode(code: string, id: string, n: number): number[] | string {
  const typed = code.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const nums: number[] = [];
  for (const w of typed) {
    const i = BY_PREFIX.get(w.slice(0, 3));
    if (i === undefined || w.length < 3) return `"${w}" isn't one of the code words`;
    nums.push(i);
  }
  if (nums.length < 2) return 'The code is too short';
  if (nums[0] !== checkByte(id)) return 'That code is for a different file';
  const per = wordsPer(n);
  const rest = nums.slice(1);
  if (rest.length % per) return 'A word is missing from the code';
  const missing: number[] = [];
  for (let j = 0; j < rest.length; j += per) missing.push(per === 1 ? rest[j] : rest[j] * 256 + rest[j + 1]);
  if (missing.some((k) => k >= n)) return 'The code names a chunk this file does not have';
  return missing;
}
