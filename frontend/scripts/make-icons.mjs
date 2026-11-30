import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const source = join(process.cwd(), 'public', 'brand', 'suzzee-icon.png');
const output = join(process.cwd(), 'public');

const resizeScript = String.raw`
from pathlib import Path
from PIL import Image
import sys

source = Image.open(sys.argv[1]).convert("RGBA")
output = Path(sys.argv[2])
icons = output / "icons"
icons.mkdir(parents=True, exist_ok=True)

def save_icon(size, path):
    source.resize((size, size), Image.Resampling.LANCZOS).save(path, format="PNG")

save_icon(192, icons / "icon-192.png")
save_icon(512, icons / "icon-512.png")
save_icon(180, icons / "apple-touch-icon.png")
save_icon(16, output / "favicon-16.png")
save_icon(32, output / "favicon-32.png")

maskable = Image.new("RGBA", (512, 512), (255, 253, 249, 255))
mark = source.resize((384, 384), Image.Resampling.LANCZOS)
maskable.alpha_composite(mark, (64, 64))
maskable.save(icons / "maskable-512.png", format="PNG")
`;

execFileSync(process.env.PYTHON || 'python', ['-c', resizeScript, source, output], {
  stdio: 'inherit',
});

const faviconPng = readFileSync(join(output, 'favicon-32.png'));
const iconHeader = Buffer.alloc(22);
iconHeader.writeUInt16LE(0, 0);
iconHeader.writeUInt16LE(1, 2);
iconHeader.writeUInt16LE(1, 4);
iconHeader.writeUInt8(32, 6);
iconHeader.writeUInt8(32, 7);
iconHeader.writeUInt16LE(1, 10);
iconHeader.writeUInt16LE(32, 12);
iconHeader.writeUInt32LE(faviconPng.length, 14);
iconHeader.writeUInt32LE(iconHeader.length, 18);
writeFileSync(join(output, 'favicon.ico'), Buffer.concat([iconHeader, faviconPng]));
