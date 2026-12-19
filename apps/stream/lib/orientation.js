import { readFileSync } from 'node:fs';

// Net camera orientation → streamselect branch map.
//
// The camera always runs at native orientation; flips are applied in the
// ffmpeg filter graph (4 branches: none / hflip / vflip / hflip+vflip,
// selected at runtime via the zmq command channel). rotate=180 is equivalent
// to hflip+vflip combined, so it XORs with the individual flips.
export function netFlipMap(o = {}) {
  const rotate180 = (Number(o.rotate) || 0) === 180;
  const h = !!o.hflip !== rotate180;
  const v = !!o.vflip !== rotate180;
  // branch order in the filtergraph: 0=none, 1=h, 2=v, 3=hv
  return { h, v, map: (h ? 1 : 0) + (v ? 2 : 0) };
}

// Persisted orientation state (admin UI -> score service -> this file).
export const CAM_ORIENT_FILE = '/var/lib/aspasia/cam-orientation.json';

export function readCamOrientation(file = CAM_ORIENT_FILE) {
  try {
    const d = JSON.parse(readFileSync(file, 'utf8'));
    return { rotate: Number(d.rotate) || 0, hflip: !!d.hflip, vflip: !!d.vflip };
  } catch { return { rotate: 0, hflip: false, vflip: false }; }
}


