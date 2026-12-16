import type {
  ChatAction,
  ChatMessage,
  ChatState,
} from '../../../shared/contracts.js';
import { apiRequest } from '../../lib/api.js';

export interface SendChatMessageResponse {
  userMessage: ChatMessage;
  assistantMessage: ChatMessage;
  state: ChatState;
}

export interface ExecuteChatActionResponse {
  ok: boolean;
  status?: string;
  action: ChatAction;
  navigateTo?: string;
  state: ChatState;
}

export interface DismissChatActionResponse {
  ok: boolean;
  state: ChatState;
}

export interface ClearChatHistoryResponse {
  ok: boolean;
  state: ChatState;
}

export function apiGetChatState(): Promise<ChatState> {
  return apiRequest<ChatState>('/api/chat');
}

export function apiSendChatMessage(content: string): Promise<SendChatMessageResponse> {
  return apiRequest<SendChatMessageResponse>('/api/chat/message', {
    method: 'POST',
    body: JSON.stringify({ content }),
  });
}

export function apiExecuteChatAction(actionId: string): Promise<ExecuteChatActionResponse> {
  return apiRequest<ExecuteChatActionResponse>('/api/chat/actions/execute', {
    method: 'POST',
    body: JSON.stringify({ actionId }),
  });
}

export function apiDismissChatAction(actionId: string): Promise<DismissChatActionResponse> {
  return apiRequest<DismissChatActionResponse>('/api/chat/actions/dismiss', {
    method: 'POST',
    body: JSON.stringify({ actionId }),
  });
}

export function apiClearChatHistory(): Promise<ClearChatHistoryResponse> {
  return apiRequest<ClearChatHistoryResponse>('/api/chat/history', {
    method: 'DELETE',
  });
}
