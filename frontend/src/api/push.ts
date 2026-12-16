import { apiClient, type ApiRequestOptions } from './client'

export interface PushConfig {
  enabled: boolean
  public_key: string | null
  subscribed_count: number
  current_endpoint_subscribed?: boolean
}

export interface GetPushConfigOptions extends ApiRequestOptions {
  endpoint?: string
}

export interface PushSubscriptionKeysPayload {
  p256dh: string
  auth: string
}

export interface PushSubscribeRequest {
  endpoint: string
  keys: PushSubscriptionKeysPayload
  device_label?: string
  user_agent?: string
}

export interface PushSubscribeResponse {
  ok: boolean
  id: string
  subscribed_count: number
}

export interface PushUnsubscribeResponse {
  ok: boolean
  subscribed_count: number
}

export interface PushTestResponse {
  ok: boolean
  sent: number
  failed: number
  removed: number
  errors?: string[]
}

export function getPushConfig(options?: GetPushConfigOptions): Promise<PushConfig> {
  const { endpoint, ...requestOptions } = options ?? {}
  const path = endpoint
    ? `/push/config?endpoint=${encodeURIComponent(endpoint)}`
    : '/push/config'
  const hasRequestOptions = Object.keys(requestOptions).length > 0
  return apiClient.get<PushConfig>(path, hasRequestOptions ? requestOptions : undefined)
}

export function subscribePush(
  payload: PushSubscribeRequest,
  options?: ApiRequestOptions,
): Promise<PushSubscribeResponse> {
  return apiClient.post<PushSubscribeResponse, PushSubscribeRequest>(
    '/push/subscriptions',
    payload,
    options,
  )
}

export function unsubscribePush(
  params: { endpoint?: string; all?: boolean } = {},
  options?: ApiRequestOptions,
): Promise<PushUnsubscribeResponse> {
  const search = new URLSearchParams()
  if (params.endpoint) search.set('endpoint', params.endpoint)
  if (params.all) search.set('all', 'true')
  const suffix = search.toString() ? `?${search.toString()}` : ''
  return apiClient.delete<PushUnsubscribeResponse>(`/push/subscriptions${suffix}`, options)
}

export function sendPushTest(options?: ApiRequestOptions): Promise<PushTestResponse> {
  return apiClient.post<PushTestResponse, Record<string, never>>('/push/test', {}, options)
}
