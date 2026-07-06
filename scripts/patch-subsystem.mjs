// Flip a PE executable's Windows subsystem to GUI (2) so Windows never allocates
// a console window for it — the reliable way to make the compiled station truly
// windowless (bun's --windows-hide-console leaves the subsystem as Console).
// Usage: node scripts/patch-subsystem.mjs <exe>
import fs from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/patch-subsystem.mjs <exe>');
  process.exit(1);
}

const buf = fs.readFileSync(file);
if (buf.readUInt16LE(0) !== 0x5a4d) {
  console.error('not a PE/MZ executable');
  process.exit(1);
}
const peOff = buf.readUInt32LE(0x3c);
if (buf.toString('ascii', peOff, peOff + 4) !== 'PE\0\0') {
  console.error('bad PE signature');
  process.exit(1);
}
// Optional header starts after the 4-byte signature + 20-byte COFF header.
// Subsystem is a UInt16 at optionalHeader + 68 (0x44), same for PE32 and PE32+.
const subsystemOff = peOff + 4 + 20 + 68;
const current = buf.readUInt16LE(subsystemOff);
const GUI = 2;
const CONSOLE = 3;

if (current === GUI) {
  console.log('subsystem already GUI (2) — no change');
  process.exit(0);
}
if (current !== CONSOLE) {
  console.warn(`unexpected subsystem ${current}; writing GUI(2) anyway`);
}
buf.writeUInt16LE(GUI, subsystemOff);
fs.writeFileSync(file, buf);
console.log(`patched subsystem ${current} -> ${GUI} (GUI, no console) in ${file}`);
