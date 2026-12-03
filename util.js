export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Блок -> предмет, которым он ставится (когда названия отличаются)
const ALIASES = {
  wall_torch: 'torch',
  soul_wall_torch: 'soul_torch',
  redstone_wall_torch: 'redstone_torch',
  redstone_wire: 'redstone',
  water: 'water_bucket',
  lava: 'lava_bucket',
  tripwire: 'string',
  potatoes: 'potato',
  carrots: 'carrot',
  wheat: 'wheat_seeds',
  beetroots: 'beetroot_seeds',
  melon_stem: 'melon_seeds',
  pumpkin_stem: 'pumpkin_seeds',
  cocoa: 'cocoa_beans',
  sweet_berry_bush: 'sweet_berries',
  cave_vines: 'glow_berries',
};

export function itemFor(blockName) {
  return ALIASES[blockName] || blockName;
}
