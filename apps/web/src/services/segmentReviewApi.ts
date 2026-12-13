import type { AxiosInstance } from 'axios';
import type { SseDataLineHandler } from '../utils/sseStream';
import type {
  components as segmentReviewComponents,
  operations as segmentReviewOperations,
} from './segment-review.generated';

type SegmentReviewSchemas = segmentReviewComponents['schemas'];
export type SegmentReviewChange = SegmentReviewSchemas['SegmentReviewChange'];
export type SegmentReviewSession = SegmentReviewSchemas['SegmentReviewSession'];
export type SegmentReviewPreview = SegmentReviewSchemas['SegmentReviewPreview'];
export type SegmentReviewRequest =
  segmentReviewOperations['actOnSegmentReview']['requestBody']['content']['application/json'];
type SegmentReviewStreamRequest =
  segmentReviewOperations['streamSegmentReview']['requestBody']['content']['application/json'];
type SegmentReviewRead =
  segmentReviewOperations['restoreSegmentReview']['responses'][200]['content']['application/json']['data'];
type SegmentReviewResult =
  segmentReviewOperations['actOnSegmentReview']['responses'][201]['content']['application/json']['data'];
type SegmentReviewEvent = SegmentReviewSchemas['SegmentReviewEvent'];

interface SegmentReviewTransport {
  http: Pick<AxiosInstance, 'get' | 'post'>;
  getApiBaseURL(): string;
  unwrapPayload<T>(value: unknown): T;
  requestAuthorizedSse(
    url: string,
    init: { method: string; body?: string; signal?: AbortSignal },
    parseMode: 'segments',
    onDataLine: SseDataLineHandler
  ): Promise<void>;
}

export function createSegmentReviewApi({
  http,
  getApiBaseURL,
  unwrapPayload,
  requestAuthorizedSse,
}: SegmentReviewTransport) {
  function path(projectId: string, chapterNo: number, expectedChapterId?: string, stream = false) {
    const route = `/api/projects/${encodeURIComponent(projectId)}/knowledge/chapters/${chapterNo}/optimize/segment-review${stream ? '/stream' : ''}`;
    return expectedChapterId
      ? `${route}?expectedChapterId=${encodeURIComponent(expectedChapterId)}`
      : route;
  }

  return {
    async getSegmentReview(projectId: string, chapterNo: number, expectedChapterId?: string) {
      const response = await http.get(path(projectId, chapterNo, expectedChapterId));
      return unwrapPayload<SegmentReviewRead>(response.data);
    },
    async segmentReview(
      projectId: string,
      chapterNo: number,
      payload: SegmentReviewRequest,
      options?: { signal?: AbortSignal; timeout?: number; expectedChapterId?: string }
    ) {
      const { expectedChapterId, ...requestOptions } = options ?? {};
      const response = await http.post(
        path(projectId, chapterNo, expectedChapterId),
        payload,
        requestOptions
      );
      return unwrapPayload<SegmentReviewResult>(response.data);
    },
    async streamSegmentReview(
      projectId: string,
      chapterNo: number,
      payload: SegmentReviewStreamRequest,
      callbacks: {
        onSegmentStart: (preview: SegmentReviewPreview) => void;
        onContent: (text: string) => void;
        onStage: (stage: 'draft' | 'continuity') => void;
      },
      signal: AbortSignal,
      expectedChapterId?: string
    ) {
      let result: Extract<SegmentReviewEvent, { event: 'end' }>['data'] | undefined;
      const url = `${getApiBaseURL()}${path(projectId, chapterNo, expectedChapterId, true)}`;
      await requestAuthorizedSse(
        url,
        { method: 'POST', body: JSON.stringify(payload), signal },
        'segments',
        (data) => {
          const event = JSON.parse(data) as SegmentReviewEvent;
          switch (event.event) {
            case 'segment_start':
              callbacks.onSegmentStart(event);
              break;
            case 'content':
              callbacks.onContent(event.data);
              break;
            case 'stage':
              callbacks.onStage(event.stage);
              break;
            case 'end':
              result = event.data;
              return true;
            case 'error':
              throw new Error(event.data);
          }
        }
      );
      if (!result) throw new Error('逐段改写连接已断开，可重新打开以恢复进度');
      return result;
    },
  };
}
