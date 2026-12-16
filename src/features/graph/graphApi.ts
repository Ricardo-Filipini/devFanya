import type {
  GraphFilterResult,
  OkfGraphPayload,
} from '../../../shared/contracts.js';
import { apiRequest } from '../../lib/api.js';

export function apiGetOkfGraph(): Promise<OkfGraphPayload> {
  return apiRequest<OkfGraphPayload>('/api/graph');
}

export function apiFilterOkfGraph(instruction: string): Promise<GraphFilterResult> {
  return apiRequest<GraphFilterResult>('/api/graph/filter', {
    method: 'POST',
    body: JSON.stringify({ instruction }),
  });
}
