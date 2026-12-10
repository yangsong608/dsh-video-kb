export type VideoKbErrorCode =
  | 'INVALID_INPUT'
  | 'CONFIG_ERROR'
  | 'HOST_SERVICE_UNAVAILABLE'
  | 'ANDROID_DEVICE_UNAVAILABLE'
  | 'COLLECT_FAILED'
  | 'DOWNLOAD_FAILED'
  | 'RECORD_FAILED'
  | 'MEDIA_PROCESS_FAILED'
  | 'ASR_FAILED'
  | 'LLM_FAILED'
  | 'VISION_MODEL_REQUIRED'
  | 'EMBEDDING_FAILED'
  | 'NOT_FOUND'
  | 'OBSIDIAN_NOT_INSTALLED'
  | 'STORAGE_ERROR'

export class VideoKbError extends Error {
  readonly code: VideoKbErrorCode
  readonly details?: Record<string, unknown>

  constructor(code: VideoKbErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'VideoKbError'
    this.code = code
    this.details = details
  }
}

export function fail(code: VideoKbErrorCode, message: string, details?: Record<string, unknown>): never {
  throw new VideoKbError(code, message, details)
}
