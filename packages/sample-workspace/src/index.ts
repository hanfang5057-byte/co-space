import type {
  ReviewApiMethod,
  ReviewApiRequestMap,
  ReviewApiResultMap,
} from '@cospace/adapter-contract';
import { dispatchReviewApi } from '@cospace/host-api';
import { createId } from '@cospace/id';
import { ReviewKernel } from '@cospace/review-core';
import { SampleReviewStorage } from './memory-storage.ts';
import type { SampleDocumentTemplate } from './templates.ts';

export { SAMPLE_LANGUAGES, sampleDocumentTemplate, sampleLanguageFromLocale } from './templates.ts';
export type {
  SampleDocumentTemplate,
  SampleLanguage,
  SampleSuggestionTemplate,
} from './templates.ts';
export { createBrowserSampleOfferStore, createSampleOfferStore } from './offer.ts';
export type { SampleOfferStorage } from './offer.ts';

export interface SampleWorkspace {
  docId: string;
  request<K extends ReviewApiMethod>(
    method: K,
    args: ReviewApiRequestMap[K],
  ): Promise<ReviewApiResultMap[K]>;
}

/**
 * Build a complete document and its pending suggestions before exposing any
 * of it. The sample uses the same ReviewKernel and authoritative dispatcher as
 * a normal workspace, but its storage is local to this object.
 */
export async function createSampleWorkspace(
  template: SampleDocumentTemplate,
): Promise<SampleWorkspace> {
  const storage = new SampleReviewStorage();
  const kernel = new ReviewKernel(storage, {
    createId,
    now: () => new Date().toISOString(),
  });
  const created = await kernel.createDocument({
    content: template.content,
    operationId: createId(),
  });
  const seeds = template.suggestions.map((suggestion) => {
    const from = template.content.indexOf(suggestion.quote);
    if (from < 0 || template.content.indexOf(suggestion.quote, from + 1) >= 0)
      throw new Error('Each sample suggestion must quote one unique passage');
    return {
      from,
      to: from + suggestion.quote.length,
      expected: suggestion.quote,
      replacement: suggestion.replacement,
      explanation: suggestion.explanation,
      author: 'sample',
      operationId: createId(),
    };
  });
  await kernel.proposeBatch({
    docId: created.id,
    baseVersion: created.version,
    suggestions: seeds,
  });

  return {
    docId: created.id,
    request: (method, args) => dispatchReviewApi(kernel, method, args),
  };
}
