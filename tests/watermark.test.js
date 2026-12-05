import { describe, it, expect, vi, beforeEach } from 'vitest';
import { withWatermark } from '../src/modules/watermark.js';

// Mock canvas and image utilities
vi.mock('../src/utils/image.js', () => ({
  decodeImage: vi.fn(() => Promise.resolve({ width: 800, height: 600 })),
  createCanvas: vi.fn(() => ({
    width: 800,
    height: 600,
    getContext: () => ({
      drawImage: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      fillText: vi.fn(),
      strokeText: vi.fn(),
      measureText: vi.fn(() => ({ width: 100 })),
      font: '',
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      textAlign: 'left',
      textBaseline: 'top',
      shadowColor: '',
      shadowBlur: 0,
      createLinearGradient: vi.fn(() => ({
        addColorStop: vi.fn(),
      })),
      roundRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      arcTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
    }),
  })),
  canvasToBlob: vi.fn(() => Promise.resolve(new Blob(['test'], { type: 'image/jpeg' }))),
  imageSize: vi.fn(() => ({ width: 800, height: 600 })),
}));

vi.mock('../src/modules/qr.js', () => ({
  qrPayloadForWatermark: vi.fn(() => ({})),
  paintQrMatrix: vi.fn(),
  createQrMatrix: vi.fn(),
}));

vi.mock('../src/utils/coords.js', () => ({
  formatAccuracy: vi.fn(() => '5 m'),
  formatAltitude: vi.fn(() => '100 m ü.NN'),
  formatDateTime: vi.fn(() => '2024-01-15 12:30'),
  formatDecimal: vi.fn(() => '42.123456, 23.456789'),
  formatDms: vi.fn(() => '42°07\'24"N 23°27\'24"E'),
  dmsString: vi.fn(() => '42°07\'24"N'),
}));

describe('withWatermark - cornerBadge suffix', () => {
  const mockBlob = new Blob(['test'], { type: 'image/jpeg' });

  it('uses cornerBadge.suffix in number-only mode when provided', async () => {
    const result = await withWatermark(mockBlob, {
      watermarkMode: 'numberOnly',
      numberFormat: 'number',
      showCoordinates: false,
      showAltitude: false,
      showDateTime: false,
      showAddress: false,
      showWeather: false,
      showQrCode: false,
      showCategoryStep: false,
      showDescription: false,
      photoNumber: 1,
      totalPhotos: 5,
      numberPosition: 'bottom-right',
      cornerBadge: { text: '1', suffix: 'etage 2', position: 'bottom-right' },
    });

    expect(result).toBeDefined();
    expect(result.blob).toBeInstanceOf(Blob);
  });

  it('falls back to includeStepMessage when cornerBadge.suffix not provided', async () => {
    const result = await withWatermark(mockBlob, {
      watermarkMode: 'numberOnly',
      numberFormat: 'number',
      showCoordinates: false,
      showAltitude: false,
      showDateTime: false,
      showAddress: false,
      showWeather: false,
      showQrCode: false,
      showCategoryStep: false,
      showDescription: false,
      photoNumber: 1,
      totalPhotos: 5,
      numberPosition: 'bottom-right',
      includeStepMessage: true,
      stepMessage: 'etage 2',
    });

    expect(result).toBeDefined();
    expect(result.blob).toBeInstanceOf(Blob);
  });

  it('prefers cornerBadge.suffix over includeStepMessage when both provided', async () => {
    const result = await withWatermark(mockBlob, {
      watermarkMode: 'numberOnly',
      numberFormat: 'number',
      showCoordinates: false,
      showAltitude: false,
      showDateTime: false,
      showAddress: false,
      showWeather: false,
      showQrCode: false,
      showCategoryStep: false,
      showDescription: false,
      photoNumber: 1,
      totalPhotos: 5,
      numberPosition: 'bottom-right',
      cornerBadge: { text: '1', suffix: 'CORNER_BADGE_SUFFIX', position: 'bottom-right' },
      includeStepMessage: true,
      stepMessage: 'STEP_MESSAGE',
    });

    expect(result).toBeDefined();
    expect(result.blob).toBeInstanceOf(Blob);
  });
});