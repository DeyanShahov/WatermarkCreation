/**
 * AI Sorter Core Module — WatermarkCreation
 * 
 * Handles the sorting engine for AI-analyzed photos:
 * - Data model for aiAnalysis (persistent in IndexedDB)
 * - EXIF cross-check with watermark timestamps
 * - Address verification (same/different/unknown)
 * - Step matching with confidence threshold
 * - Chronological ordering within steps
 * - Inter-step chronology validation
 * - Report building
 * - Cache management with stepSignature
 * - Settings adapter for AI configuration
 */

import { getEffectiveSettings } from './ai.js';
import { readExifData } from '../modules/exif.js';
import { updatePhoto, getPhoto } from '../modules/storage.js';

// ============================================================================
// CONSTANTS & DEFAULTS
// ============================================================================

/** Default confidence threshold for assignment (70%) */
export const DEFAULT_CONFIDENCE_THRESHOLD = 70;

/** EXIF vs Watermark time discrepancy tolerance (5 minutes) */
export const TIME_DISCREPANCY_TOLERANCE_MS = 5 * 60 * 1000;

/** AI Analysis schema version */
export const AI_ANALYSIS_VERSION = 1;

/** Storage key for confidence threshold per category */
const CONFIDENCE_THRESHOLD_KEY = 'ai-confidence-threshold';

// ============================================================================
// AI ANALYSIS DATA MODEL (per §3.4 in project plan)
// ============================================================================

/**
 * Create a complete aiAnalysis object from raw vision result + EXIF + category context.
 * This is the structure stored in photo.aiAnalysis in IndexedDB.
 */
export function createAiAnalysis({
  photoId,
  visionResult,
  exifData,
  categoryId,
  categoryAddress,
  steps,
  threshold = DEFAULT_CONFIDENCE_THRESHOLD,
  route = 'direct',
  model = 'qwen/qwen3.8-27b'
}) {
  const analyzedAt = new Date().toISOString();
  
  // Build step signature for cache validation
  const stepSignature = buildStepSignature(steps, categoryAddress);

  // Normalize watermark date/time from German formats
  const { date: wmDate, time: wmTime } = normalizeWatermarkDateTime(
    visionResult.watermark?.date,
    visionResult.watermark?.time
  );

  // Effective datetime: EXIF > Watermark > null
  const exifDateTime = exifData?.dateTime ? new Date(exifData.dateTime) : null;
  const wmDateTime = (wmDate && wmTime) ? new Date(`${wmDate}T${wmTime}`) : null;
  const effectiveDateTime = exifDateTime ?? wmDateTime ?? null;
  const effectiveDateTimeSource = exifDateTime ? 'exif' : (wmDateTime ? 'watermark' : 'none');

  // EXIF cross-check
  const exifCrossCheck = buildExifCrossCheck(exifDateTime, wmDateTime);

  // Address check
  const addressCheck = buildAddressCheck(visionResult.addressCheck, categoryAddress);

  // Step matches with verdict normalization
  const stepMatches = normalizeStepMatches(visionResult.stepMatches, steps);

  // Best step selection
  const bestStep = selectBestStep(stepMatches, threshold);

  // Determine status
  const status = determineStatus(bestStep, addressCheck, threshold);

  // Warnings collection
  const warnings = collectWarnings({
    exifCrossCheck,
    addressCheck,
    bestStep,
    effectiveDateTime,
    stepMatches
  });

  return {
    version: AI_ANALYSIS_VERSION,
    analyzedAt,
    model,
    route,                    // 'direct' | 'proxy'
    categoryId,
    stepSignature,            // hash for cache validity
    watermark: {
      present: visionResult.watermark?.present ?? false,
      rawText: visionResult.watermark?.rawText ?? '',
      date: wmDate,
      time: wmTime,
      city: visionResult.watermark?.city ?? null,
      address: visionResult.watermark?.address ?? null,
      other: visionResult.watermark?.other ?? {}
    },
    exifCrossCheck,
    effectiveDateTime: effectiveDateTime?.toISOString() ?? null,
    effectiveDateTimeSource,
    content: {
      sceneDescription: visionResult.content?.sceneDescription ?? '',
      detectedElements: visionResult.content?.detectedElements ?? []
    },
    stepMatches,
    bestStepId: bestStep?.stepId ?? null,
    addressCheck,
    status,                   // 'assigned' | 'irrelevant' | 'possible-other-site' | 'error'
    warnings,
    error: null
  };
}

/**
 * Normalize watermark date/time from various formats to ISO.
 * Handles German formats: DD.MM.YYYY, DD.MM.YY, HH:MM, HH:MM:SS
 */
export function normalizeWatermarkDateTime(rawDate, rawTime) {
  let date = null;
  let time = null;

  if (rawDate) {
    // Try ISO format first (YYYY-MM-DD)
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      date = rawDate;
    }
    // Try DD.MM.YYYY or DD.MM.YY
    else {
      const dateMatch = String(rawDate).match(/(\d{1,2})[.\-\/](\d{1,2})[.\-\/](\d{2,4})/);
      if (dateMatch) {
        let day = parseInt(dateMatch[1], 10);
        let month = parseInt(dateMatch[2], 10);
        let year = parseInt(dateMatch[3], 10);
        if (year < 100) year += 2000;
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
          date = `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}`;
        }
      }
    }
  }

  if (rawTime) {
    // Try HH:MM or HH:MM:SS
    const timeMatch = String(rawTime).match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (timeMatch) {
      const hour = parseInt(timeMatch[1], 10);
      const minute = parseInt(timeMatch[2], 10);
      if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
        time = `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`;
      }
    }
  }

  return { date, time };
}

/**
 * Build EXIF cross-check result.
 */
function buildExifCrossCheck(exifDateTime, wmDateTime) {
  let discrepancy = false;
  let note = '';

  if (exifDateTime && wmDateTime) {
    const diffMs = Math.abs(exifDateTime.getTime() - wmDateTime.getTime());
    discrepancy = diffMs > TIME_DISCREPANCY_TOLERANCE_MS;
    const diffMin = Math.round(diffMs / 60000);
    note = discrepancy
      ? `EXIF и воден знак се разминават с ${diffMin} мин (толеранс 5 мин) — използван е EXIF`
      : `EXIF и воден знак съвпадат (в рамките на ${diffMin} мин)`;
  } else if (exifDateTime) {
    note = 'Само EXIF данни са налични';
  } else if (wmDateTime) {
    note = 'Само воден знак данни са налични';
  } else {
    note = 'Няма времеви метаданни (нито EXIF, нито воден знак)';
  }

  return {
    exifDateTime: exifDateTime?.toISOString() ?? null,
    watermarkDateTime: wmDateTime?.toISOString() ?? null,
    discrepancy,
    note
  };
}

/**
 * Build address check result from vision + category address.
 */
function buildAddressCheck(visionAddressCheck, categoryAddress) {
  return {
    categoryAddress: categoryAddress ?? null,
    watermarkAddress: visionAddressCheck?.note ?? null,
    verdict: visionAddressCheck?.verdict ?? 'unknown',
    note: visionAddressCheck?.note ?? 'Няма адресна проверка'
  };
}

/**
 * Normalize step matches from vision result, ensuring all steps are represented.
 */
function normalizeStepMatches(visionStepMatches, steps) {
  const visionMap = new Map((visionStepMatches || []).map(m => [m.stepId, m]));
  
  return steps.map(step => {
    const vm = visionMap.get(step.id);
    if (vm) {
      return {
        stepId: step.id,
        verdict: vm.verdict ?? 'no-match',
        confidence: Math.max(0, Math.min(100, Math.round(vm.confidence ?? 0))),
        matched: Array.isArray(vm.matched) ? vm.matched : [],
        missing: Array.isArray(vm.missing) ? vm.missing : [],
        reason: vm.reason ?? 'Няма обяснение от AI'
      };
    }
    // Step not in vision result (shouldn't happen, but handle gracefully)
    return {
      stepId: step.id,
      verdict: 'no-match',
      confidence: 0,
      matched: [],
      missing: [step.description ?? 'Няма описание'],
      reason: 'Стъпката не е анализирана от AI'
    };
  });
}

/**
 * Select best matching step based on confidence.
 * Priority: match > partial > no-match, then highest confidence.
 */
function selectBestStep(stepMatches, threshold) {
  const candidates = stepMatches
    .filter(m => m.verdict === 'match' || m.verdict === 'partial')
    .sort((a, b) => b.confidence - a.confidence);

  if (candidates.length === 0) return null;
  
  const best = candidates[0];
  // Even if below threshold, return it for reporting (status will be 'irrelevant')
  return best;
}

/**
 * Determine photo assignment status.
 */
function determineStatus(bestStep, addressCheck, threshold) {
  // Address mismatch overrides everything
  if (addressCheck.verdict === 'different') {
    return 'possible-other-site';
  }
  
  if (!bestStep) return 'irrelevant';
  if (bestStep.confidence < threshold) return 'irrelevant';
  if (bestStep.verdict === 'no-match') return 'irrelevant';
  
  return 'assigned';
}

/**
 * Collect all warnings for the report.
 */
function collectWarnings({ exifCrossCheck, addressCheck, bestStep, effectiveDateTime, stepMatches }) {
  const warnings = [];

  if (exifCrossCheck.discrepancy) {
    warnings.push(`⚠️ Времево разминаване: ${exifCrossCheck.note}`);
  }

  if (addressCheck.verdict === 'different') {
    warnings.push(`📍 Адресът на снимката (${addressCheck.watermarkAddress}) не съвпада с адреса на категорията (${addressCheck.categoryAddress}) — възможен друг обект`);
  } else if (addressCheck.verdict === 'unknown') {
    warnings.push('❓ Адресът не може да се провери (липсва адрес във водния знак или в категорията)');
  }

  if (bestStep && bestStep.verdict === 'partial') {
    warnings.push(`🔶 Частично съвпадение със стъпка "${bestStep.stepId}": липсват ${bestStep.missing.join(', ') || 'елементи'}`);
  }

  if (!effectiveDateTime) {
    warnings.push('🕐 Няма времеви метаданни — снимката ще отиде в края на хронологичната наредба');
  }

  // Check for very low confidence matches
  const lowConfidence = stepMatches.filter(m => m.verdict !== 'no-match' && m.confidence > 0 && m.confidence < 30);
  if (lowConfidence.length > 0) {
    warnings.push(`📉 Нисък увереност за стъпки: ${lowConfidence.map(m => m.stepId).join(', ')}`);
  }

  return warnings;
}

/**
 * Build step signature for cache validation.
 * Hash of step IDs + descriptions + category address.
 */
export function buildStepSignature(steps, categoryAddress) {
  const stepData = steps
    .map(s => `${s.id}|${s.description ?? ''}`)
    .sort()
    .join(';');
  const addr = categoryAddress ?? '';
  const combined = `${stepData}##${addr}`;
  
  // Simple hash (FNV-1a 32-bit)
  let hash = 0x811c9dc5;
  for (let i = 0; i < combined.length; i++) {
    hash ^= combined.charCodeAt(i);
    hash = (hash * 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

// ============================================================================
// STORAGE HELPERS
// ============================================================================

/**
 * Save AI analysis to photo record in IndexedDB.
 * Merges with existing photo data.
 */
export async function saveAiAnalysis(photoId, analysis) {
  const photo = await getPhoto(photoId);
  if (!photo) {
    throw new Error(`Photo ${photoId} not found`);
  }
  const updated = { ...photo, aiAnalysis: analysis };
  await updatePhoto(photoId, updated);
  return updated;
}

/**
 * Get AI analysis from photo record.
 */
export async function getAiAnalysis(photoId) {
  const photo = await getPhoto(photoId);
  return photo?.aiAnalysis ?? null;
}

/**
 * Check if cached AI analysis is valid for current category/steps.
 */
export function isCacheValid(photo, categoryId, currentStepSignature) {
  if (!photo.aiAnalysis) return false;
  if (photo.aiAnalysis.categoryId !== categoryId) return false;
  if (photo.aiAnalysis.stepSignature !== currentStepSignature) return false;
  return true;
}

// ============================================================================
// CONFIDENCE THRESHOLD SETTINGS
// ============================================================================

/**
 * Get confidence threshold for a category (or global default).
 * Stored in IndexedDB settings store.
 */
export async function getConfidenceThreshold(categoryId = null) {
  const { getSetting, saveSetting } = await import('../modules/storage.js');
  
  const key = categoryId ? `${CONFIDENCE_THRESHOLD_KEY}-${categoryId}` : CONFIDENCE_THRESHOLD_KEY;
  const stored = await getSetting(key);
  return stored ?? DEFAULT_CONFIDENCE_THRESHOLD;
}

/**
 * Save confidence threshold for a category (or global).
 */
export async function setConfidenceThreshold(threshold, categoryId = null) {
  const { saveSetting } = await import('../modules/storage.js');
  
  const value = Math.max(0, Math.min(100, Math.round(threshold)));
  const key = categoryId ? `${CONFIDENCE_THRESHOLD_KEY}-${categoryId}` : CONFIDENCE_THRESHOLD_KEY;
  await saveSetting(key, value);
  return value;
}

// ============================================================================
// AI SETTINGS ADAPTER (compatible with geo-weather-enricher.js + ai.js)
// ============================================================================

/**
 * Adapter to get AI settings for vision analysis.
 * Works with both current geo-weather-enricher.js (which delegates to ai.js)
 * and future ai.js directly.
 */
export async function getVisionAISettings(categoryId = null) {
  // Use the unified ai.js getEffectiveSettings
  const settings = await getEffectiveSettings(categoryId);
  
  return {
    endpoint: settings.endpoint,
    model: settings.model,
    apiKey: settings.apiKey,
    prompt: settings.prompt,
    hasCategorySettings: settings.hasCategorySettings,
    keySource: settings.keySource,        // 'browser' | 'none'
    route: settings.keySource === 'browser' ? 'direct' : 'proxy'
  };
}

/**
 * Check if category has custom AI settings (for UI feedback).
 */
export async function hasCategoryAISettings(categoryId) {
  if (!categoryId) return false;
  try {
    const settings = await getEffectiveSettings(categoryId);
    return settings.hasCategorySettings;
  } catch {
    return false;
  }
}

// ============================================================================
// PHASE 3: SORTING ENGINE — ORCHESTRATION & ASSIGNMENT
// ============================================================================

/**
 * Resolve a single photo: combine EXIF + AI vision result + category context.
 * This is the core orchestration function that produces the final aiAnalysis.
 */
export async function resolvePhoto(photo, exifData, aiResult, category, threshold = DEFAULT_CONFIDENCE_THRESHOLD) {
  const categoryId = category.id;
  const categoryAddress = category.enrichment?.address ?? null;
  const steps = category.steps ?? [];
  
  // Create the full AI analysis using existing function
  const analysis = createAiAnalysis({
    photoId: photo.id,
    visionResult: aiResult,
    exifData,
    categoryId,
    categoryAddress,
    steps,
    threshold,
    route: aiResult._meta?.route ?? 'direct',
    model: aiResult._meta?.model ?? 'qwen/qwen3.8-27b'
  });

  // Save to IndexedDB
  await saveAiAnalysis(photo.id, analysis);

  return { photoId: photo.id, analysis, photo };
}

/**
 * Assign resolved photos to steps with chronological ordering.
 * Updates photo records in IndexedDB and category step photoIds.
 */
export async function assignPhotos(category, resolvedPhotos) {
  const categoryId = category.id;
  const steps = category.steps ?? [];
  const stepIdToStep = new Map(steps.map(s => [s.id, s]));

  // Group assigned photos by bestStepId
  const assignedByStep = new Map();
  const unassigned = [];

  for (const { photoId, analysis } of resolvedPhotos) {
    if (analysis.status === 'assigned' && analysis.bestStepId) {
      if (!assignedByStep.has(analysis.bestStepId)) {
        assignedByStep.set(analysis.bestStepId, []);
      }
      assignedByStep.get(analysis.bestStepId).push({ photoId, analysis });
    } else {
      unassigned.push({ photoId, analysis });
    }
  }

  // Sort within each step by effectiveDateTime (ascending), nulls last
  for (const [stepId, photos] of assignedByStep) {
    photos.sort((a, b) => {
      const timeA = a.analysis.effectiveDateTime ? new Date(a.analysis.effectiveDateTime).getTime() : Infinity;
      const timeB = b.analysis.effectiveDateTime ? new Date(b.analysis.effectiveDateTime).getTime() : Infinity;
      if (timeA !== timeB) return timeA - timeB;
      // Tie-breaker: confidence descending
      return b.analysis.stepMatches.find(m => m.stepId === stepId)?.confidence ?? 0 
           - a.analysis.stepMatches.find(m => m.stepId === stepId)?.confidence ?? 0;
    });
  }

  // Update photo records with categoryId, stepId, position
  const updatedPhotoIds = new Set();
  let position = 1;

  // Process steps in their defined order
  for (const step of steps) {
    const photosInStep = assignedByStep.get(step.id) ?? [];
    for (const { photoId, analysis } of photosInStep) {
      await updatePhoto(photoId, {
        categoryId,
        stepId: step.id,
        position: position++,
        aiAnalysis: analysis // Ensure latest analysis is saved
      });
      updatedPhotoIds.add(photoId);
    }
    // Update step's photoIds array (maintain compatibility with existing logic)
    step.photoIds = photosInStep.map(p => p.photoId);
  }

  // Handle unassigned photos - remove from category/step but keep in gallery
  for (const { photoId, analysis } of unassigned) {
    await updatePhoto(photoId, {
      categoryId: null,
      stepId: null,
      position: 0,
      aiAnalysis: analysis
    });
  }

  // Return assignment summary
  return {
    assigned: Array.from(assignedByStep.values()).flat().length,
    unassigned: unassigned.length,
    byStep: Object.fromEntries(
      Array.from(assignedByStep.entries()).map(([stepId, photos]) => [stepId, photos.length])
    ),
    stepPhotoIds: Object.fromEntries(
      steps.map(s => [s.id, s.photoIds ?? []])
    )
  };
}

/**
 * Check chronological anomalies BETWEEN steps.
 * Heuristic: if max time of step i > min time of step i+1 → anomaly warning.
 */
export function checkInterStepChronology(category, assignedPhotos) {
  const steps = category.steps ?? [];
  const anomalies = [];

  // Build time ranges per step
  const stepTimeRanges = new Map();
  
  for (const { photoId, analysis } of assignedPhotos) {
    if (analysis.status !== 'assigned' || !analysis.effectiveDateTime) continue;
    const stepId = analysis.bestStepId;
    if (!stepId) continue;
    
    const time = new Date(analysis.effectiveDateTime).getTime();
    if (!stepTimeRanges.has(stepId)) {
      stepTimeRanges.set(stepId, { min: time, max: time, photos: [] });
    }
    const range = stepTimeRanges.get(stepId);
    range.min = Math.min(range.min, time);
    range.max = Math.max(range.max, time);
    range.photos.push({ photoId, time });
  }

  // Check consecutive steps
  for (let i = 0; i < steps.length - 1; i++) {
    const currentStep = steps[i];
    const nextStep = steps[i + 1];
    
    const currentRange = stepTimeRanges.get(currentStep.id);
    const nextRange = stepTimeRanges.get(nextStep.id);
    
    if (!currentRange || !nextRange) continue; // One step has no timed photos
    
    // Check if latest photo in current step is AFTER earliest in next step
    if (currentRange.max > nextRange.min) {
      const overlapMs = currentRange.max - nextRange.min;
      const overlapMin = Math.round(overlapMs / 60000);
      
      // Find the specific photos causing the anomaly
      const latePhotos = currentRange.photos.filter(p => p.time > nextRange.min);
      const earlyPhotos = nextRange.photos.filter(p => p.time < currentRange.max);
      
      anomalies.push({
        type: 'chronology-overlap',
        stepA: { id: currentStep.id, name: currentStep.name },
        stepB: { id: nextStep.id, name: nextStep.name },
        message: `Хронологична аномалия: "${currentStep.name}" (най-късно: ${new Date(currentRange.max).toLocaleTimeString()}) е след "${nextStep.name}" (най-рано: ${new Date(nextRange.min).toLocaleTimeString()}) — застъпване ${overlapMin} мин`,
        overlapMinutes: overlapMin,
        latePhotos: latePhotos.map(p => p.photoId),
        earlyPhotos: earlyPhotos.map(p => p.photoId),
        severity: overlapMin > 60 ? 'high' : 'medium'
      });
    }
  }

  return anomalies;
}

/**
 * Build comprehensive report for the AI sorting operation.
 */
export function buildReport({
  category,
  totalPhotos,
  resolvedPhotos,
  assignmentResult,
  interStepAnomalies,
  throttleStatus,
  elapsedMs,
  cacheHits
}) {
  const assigned = resolvedPhotos.filter(r => r.analysis.status === 'assigned');
  const irrelevant = resolvedPhotos.filter(r => r.analysis.status === 'irrelevant');
  const possibleOtherSite = resolvedPhotos.filter(r => r.analysis.status === 'possible-other-site');
  const errors = resolvedPhotos.filter(r => r.analysis.status === 'error');

  // Per-photo details
  const photoDetails = resolvedPhotos.map(({ photoId, analysis }) => {
    const bestMatch = analysis.stepMatches.find(m => m.stepId === analysis.bestStepId);
    return {
      photoId,
      filename: analysis.watermark?.rawText ? '' : '', // Will be filled by caller
      status: analysis.status,
      stepId: analysis.bestStepId,
      stepName: bestMatch ? bestMatch.stepId : null,
      confidence: bestMatch?.confidence ?? 0,
      verdict: bestMatch?.verdict ?? 'none',
      reason: bestMatch?.reason ?? '',
      matched: bestMatch?.matched ?? [],
      missing: bestMatch?.missing ?? [],
      watermark: {
        present: analysis.watermark.present,
        rawText: analysis.watermark.rawText,
        date: analysis.watermark.date,
        time: analysis.watermark.time,
        city: analysis.watermark.city,
        address: analysis.watermark.address
      },
      exifCrossCheck: analysis.exifCrossCheck,
      effectiveDateTime: analysis.effectiveDateTime,
      effectiveDateTimeSource: analysis.effectiveDateTimeSource,
      content: {
        sceneDescription: analysis.content.sceneDescription,
        detectedElements: analysis.content.detectedElements
      },
      addressCheck: analysis.addressCheck,
      warnings: analysis.warnings,
      error: analysis.error
    };
  });

  return {
    summary: {
      categoryId: category.id,
      categoryName: category.name,
      totalPhotos,
      assigned: assigned.length,
      irrelevant: irrelevant.length,
      possibleOtherSite: possibleOtherSite.length,
      errors: errors.length,
      warningsTotal: resolvedPhotos.reduce((sum, r) => sum + r.analysis.warnings.length, 0),
      interStepAnomalies: interStepAnomalies.length,
      cacheHits,
      cacheHitRate: totalPhotos > 0 ? Math.round((cacheHits / totalPhotos) * 100) : 0,
      model: resolvedPhotos[0]?.analysis?.model ?? 'unknown',
      route: resolvedPhotos[0]?.analysis?.route ?? 'unknown',
      elapsedMs,
      estimatedTimeRemaining: throttleStatus?.estimatedTotalTime?.(resolvedPhotos.filter(r => r.analysis.status !== 'error').length) ?? 0
    },
    photoDetails,
    interStepAnomalies,
    assignment: assignmentResult,
    generatedAt: new Date().toISOString()
  };
}

/**
 * Main batch orchestration: process all photos in a category with AI vision.
 * Handles cache, throttle, progress callbacks, error isolation.
 */
export async function processCategoryPhotosWithAI({
  category,
  photos,                    // Array of photo objects with .file (Blob) and .id
  throttle,                  // GroqTokenThrottle instance
  onProgress,                // (current, total, photoId, status, result?) => void
  onError,                   // (photoId, error) => void
  signal,                    // AbortSignal
  forceReanalyze = false,
  confidenceThreshold = null // Will use category default if null
}) {
  const categoryId = category.id;
  const categoryName = category.name;
  const categoryAddress = category.enrichment?.address ?? null;
  const steps = category.steps ?? [];
  const threshold = confidenceThreshold ?? await getConfidenceThreshold(categoryId);
  const stepSignature = buildStepSignature(steps, categoryAddress);

  const results = [];
  let cacheHits = 0;
  const startTime = Date.now();

  // Import vision functions dynamically to avoid circular deps
  const { downscaleToBase64, analyzePhoto } = await import('./ai-vision.js');
  const { readExifData } = await import('../modules/exif.js');

  for (let i = 0; i < photos.length; i++) {
    if (signal?.aborted) {
      throw new Error('Batch aborted by user');
    }

    const photo = photos[i];
    onProgress?.(i + 1, photos.length, photo.id, { status: 'checking-cache' });

    // CHECK CACHE FIRST (before throttle!)
    const existingPhoto = await getPhoto(photo.id);
    if (!forceReanalyze && existingPhoto && isCacheValid(existingPhoto, categoryId, stepSignature)) {
      // Cache hit - use existing analysis
      cacheHits++;
      onProgress?.(i + 1, photos.length, photo.id, { status: 'cache-hit', analysis: existingPhoto.aiAnalysis });
      results.push({ photoId: photo.id, analysis: existingPhoto.aiAnalysis, fromCache: true });
      continue;
    }

    // Cache miss or force re-analyze
    onProgress?.(i + 1, photos.length, photo.id, { status: 'downscaling' });

    try {
      // Wait for throttle (respects TPM + RPD)
      await throttle.wait();

      // Downscale image
      onProgress?.(i + 1, photos.length, photo.id, { status: 'downscaling' });
      const imageBase64 = await downscaleToBase64(photo.file);

      // Read EXIF
      onProgress?.(i + 1, photos.length, photo.id, { status: 'reading-exif' });
      const exifData = await readExifData(photo.file);

      // Analyze with vision
      onProgress?.(i + 1, photos.length, photo.id, { status: 'analyzing' });
      const aiResult = await analyzePhoto({
        imageBase64,
        categoryName,
        categoryAddress,
        steps,
        categoryId,
        signal
      });

      // Resolve photo (EXIF cross-check + address check + step matching + save)
      onProgress?.(i + 1, photos.length, photo.id, { status: 'resolving' });
      const resolved = await resolvePhoto(photo, exifData, aiResult, category, threshold);

      results.push({ photoId: photo.id, analysis: resolved.analysis, fromCache: false });
      onProgress?.(i + 1, photos.length, photo.id, { status: 'done', analysis: resolved.analysis });

    } catch (error) {
      // Per-photo error isolation
      console.error(`[ai-sorter] Photo ${photo.id} failed:`, error);
      const errorAnalysis = {
        version: AI_ANALYSIS_VERSION,
        analyzedAt: new Date().toISOString(),
        model: 'qwen/qwen3.8-27b',
        route: 'error',
        categoryId,
        stepSignature,
        status: 'error',
        error: error.message,
        warnings: [`AI анализ неуспешен: ${error.message}`]
      };
      await saveAiAnalysis(photo.id, errorAnalysis);
      
      results.push({ photoId: photo.id, analysis: errorAnalysis, fromCache: false, error: error.message });
      onProgress?.(i + 1, photos.length, photo.id, { status: 'error', error: error.message });
      onError?.(photo.id, error);

      // If rate limited, throttle will handle on next iteration
      if (error.message.includes('429') || error.message.includes('rate limit')) {
        throttle.onRateLimited();
      }
    }
  }

  // Assign photos to steps
  onProgress?.(photos.length, photos.length, null, { status: 'assigning' });
  const assignmentResult = await assignPhotos(category, results);

  // Check inter-step chronology
  onProgress?.(photos.length, photos.length, null, { status: 'checking-chronology' });
  const interStepAnomalies = checkInterStepChronology(category, results);

  // Build report
  const report = buildReport({
    category,
    totalPhotos: photos.length,
    resolvedPhotos: results,
    assignmentResult,
    interStepAnomalies,
    throttleStatus: throttle.getStatus(),
    elapsedMs: Date.now() - startTime,
    cacheHits
  });

  return { results, assignmentResult, interStepAnomalies, report, cacheHits };
}

// ============================================================================
// EXPORTS
// ============================================================================

// All functions and constants are already exported via 'export' keyword on their declarations.
// The default export below provides a convenient namespace object.

export default {
  // Constants
  DEFAULT_CONFIDENCE_THRESHOLD,
  TIME_DISCREPANCY_TOLERANCE_MS,
  AI_ANALYSIS_VERSION,

  // Data model
  createAiAnalysis,
  normalizeWatermarkDateTime,
  buildStepSignature,

  // Storage
  saveAiAnalysis,
  getAiAnalysis,
  isCacheValid,

  // Settings
  getConfidenceThreshold,
  setConfidenceThreshold,

  // Adapter
  getVisionAISettings,
  hasCategoryAISettings
};