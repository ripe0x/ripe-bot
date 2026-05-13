/**
 * Grid Composite Service
 *
 * Creates composite grid images from multiple edition images.
 * Handles odd numbers with centered last rows.
 */

import sharp from 'sharp';

// Grid configuration
const TILE_SIZE = 400; // Each tile is 400x400
const GAP = 8; // Gap between tiles
const BACKGROUND_COLOR = { r: 232, g: 232, b: 232, alpha: 1 }; // Light background (#E8E8E8)

export interface GridCompositeOptions {
  tileWidth?: number;
  tileHeight?: number;
  gap?: number;
  padding?: number; // outer padding around the whole grid
  background?: { r: number; g: number; b: number; alpha: number };
  tileFit?: 'contain' | 'cover';
  format?: 'png' | 'jpeg';
  jpegQuality?: number;
}

interface GridLayout {
  cols: number;
  rows: number;
  positions: Array<{ x: number; y: number }>;
  width: number;
  height: number;
}

/**
 * Calculate optimal grid layout based on image count
 * Prioritizes visually balanced layouts
 */
export function calculateGridLayout(
  count: number,
  opts: { tileWidth?: number; tileHeight?: number; gap?: number; padding?: number } = {}
): GridLayout {
  const tileWidth = opts.tileWidth ?? TILE_SIZE;
  const tileHeight = opts.tileHeight ?? tileWidth;
  const gap = opts.gap ?? GAP;
  const padding = opts.padding ?? 0;

  if (count === 0) {
    return { cols: 0, rows: 0, positions: [], width: 0, height: 0 };
  }

  if (count === 1) {
    return {
      cols: 1,
      rows: 1,
      positions: [{ x: padding, y: padding }],
      width: tileWidth + padding * 2,
      height: tileHeight + padding * 2,
    };
  }

  // Optimal layouts: [cols, rows] for specific counts
  // Small counts use horizontal rows, larger counts use balanced grids
  const optimalLayouts: Record<number, [number, number]> = {
    2: [2, 1],  // horizontal row
    3: [3, 1],  // horizontal row
    4: [2, 2],  // square
    5: [3, 2],  // 3 top, 2 bottom
    6: [3, 2],  // 2 rows of 3
    7: [4, 2],  // 4 top, 3 bottom
    8: [4, 2],  // 2 rows of 4
    9: [3, 3],  // square
    10: [5, 2], // 2 rows of 5
    11: [4, 3], // 4-4-3
    12: [4, 3], // 3 rows of 4
    13: [5, 3], // 5-5-3
    14: [5, 3], // 5-5-4
    15: [5, 3], // 3 rows of 5
    16: [4, 4], // square
    17: [6, 3], // 6-6-5
    18: [6, 3], // 3 rows of 6
    19: [5, 4], // 5-5-5-4
    20: [5, 4], // 4 rows of 5
  };

  let cols: number;
  let rows: number;

  if (optimalLayouts[count]) {
    [cols, rows] = optimalLayouts[count];
  } else {
    // For larger counts, find the most square-like arrangement
    // that doesn't exceed 6 columns
    cols = Math.min(6, Math.ceil(Math.sqrt(count)));
    rows = Math.ceil(count / cols);
  }

  const positions: Array<{ x: number; y: number }> = [];

  for (let i = 0; i < count; i++) {
    const row = Math.floor(i / cols);
    const col = i % cols;

    const x = padding + col * (tileWidth + gap);
    const y = padding + row * (tileHeight + gap);

    positions.push({ x, y });
  }

  const width = cols * tileWidth + (cols - 1) * gap + padding * 2;
  const height = rows * tileHeight + (rows - 1) * gap + padding * 2;

  return { cols, rows, positions, width, height };
}

/**
 * Create a tile with image scaled to fit (centered, no crop)
 */
async function createTile(
  imageBuffer: Buffer,
  tileWidth: number,
  tileHeight: number,
  fit: 'contain' | 'cover',
  background: { r: number; g: number; b: number; alpha: number }
): Promise<Buffer> {
  const resized = await sharp(imageBuffer)
    .resize(tileWidth, tileHeight, {
      fit,
      background,
    })
    .png()
    .toBuffer();

  return resized;
}

/**
 * Create a composite grid image from multiple image buffers
 */
export async function createGridComposite(
  images: Buffer[],
  options: GridCompositeOptions = {}
): Promise<Buffer> {
  if (images.length === 0) {
    throw new Error('Cannot create grid with no images');
  }

  const tileWidth = options.tileWidth ?? TILE_SIZE;
  const tileHeight = options.tileHeight ?? tileWidth;
  const gap = options.gap ?? GAP;
  const padding = options.padding ?? 0;
  const background = options.background ?? BACKGROUND_COLOR;
  const tileFit = options.tileFit ?? 'contain';
  const format = options.format ?? 'png';
  const jpegQuality = options.jpegQuality ?? 92;

  const encode = (s: sharp.Sharp): Promise<Buffer> => {
    if (format === 'jpeg') {
      return s.flatten({ background }).jpeg({ quality: jpegQuality, mozjpeg: true }).toBuffer();
    }
    if (images.length > 20) {
      return s.png({ compressionLevel: 9, palette: true }).toBuffer();
    }
    return s.png().toBuffer();
  };

  if (images.length === 1) {
    const tile = await createTile(images[0]!, tileWidth, tileHeight, tileFit, background);
    if (padding === 0) {
      return encode(sharp(tile));
    }
    // Wrap single tile in outer padding
    return encode(
      sharp({
        create: {
          width: tileWidth + padding * 2,
          height: tileHeight + padding * 2,
          channels: 4,
          background,
        },
      }).composite([{ input: tile, left: padding, top: padding }])
    );
  }

  const layout = calculateGridLayout(images.length, { tileWidth, tileHeight, gap, padding });

  // Create tiles for all images (scaled to fit, centered, no crop)
  const tiles = await Promise.all(
    images.map((img) => createTile(img, tileWidth, tileHeight, tileFit, background))
  );

  // Create composite operations
  const compositeOps = tiles.map((tile, i) => {
    const pos = layout.positions[i]!;
    return {
      input: tile,
      left: Math.round(pos.x),
      top: Math.round(pos.y),
    };
  });

  // Create the composite image
  const composite = sharp({
    create: {
      width: layout.width,
      height: layout.height,
      channels: 4,
      background,
    },
  })
    .composite(compositeOps);

  return encode(composite);
}

/**
 * Get grid dimensions for a given count (useful for testing/preview)
 */
export function getGridDimensions(count: number): { width: number; height: number; cols: number; rows: number } {
  const layout = calculateGridLayout(count);
  return {
    width: layout.width,
    height: layout.height,
    cols: layout.cols,
    rows: layout.rows,
  };
}
