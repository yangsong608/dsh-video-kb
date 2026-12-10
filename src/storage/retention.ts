import fs from 'node:fs'
import type { VideoKbRepository } from './repository.ts'

export interface RetentionApplyResult {
  videoId: string
  action: 'kept' | 'deleted' | 'no_local_file'
  reason: string
  deletedPath?: string
}

export class RetentionManager {
  private readonly repo: VideoKbRepository
  private readonly globalKeepByDefault: boolean

  constructor(repo: VideoKbRepository, globalKeepByDefault = false) {
    this.repo = repo
    this.globalKeepByDefault = globalKeepByDefault
  }

  shouldKeepVideo(videoId: string): { keep: boolean; reason: string } {
    const video = this.repo.getVideoById(videoId)
    if (!video) return { keep: false, reason: 'video_not_found' }
    if (video.keepVideo) return { keep: true, reason: 'video_marked_permanent' }

    const category = this.repo.getCategoryById(video.categoryId)
    if (category?.keepVideoByDefault) {
      return { keep: true, reason: `category_${category.id}_keep_by_default` }
    }
    if (this.globalKeepByDefault) {
      return { keep: true, reason: 'global_keep_by_default' }
    }
    return { keep: false, reason: 'default_cleanup_after_analysis' }
  }

  applyPolicy(videoId: string): RetentionApplyResult {
    const video = this.repo.getVideoById(videoId)
    if (!video || !video.localVideoPath) {
      return { videoId, action: 'no_local_file', reason: 'no_local_video_file' }
    }

    const decision = this.shouldKeepVideo(videoId)
    if (decision.keep) {
      return { videoId, action: 'kept', reason: decision.reason }
    }

    const targetPath = video.localVideoPath
    try {
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath)
      }
    } catch {
      /* ignore missing file errors */
    }
    this.repo.clearLocalVideoPath(videoId)
    return {
      videoId,
      action: 'deleted',
      reason: decision.reason,
      deletedPath: targetPath,
    }
  }

  sweepAllAnalyzed(): RetentionApplyResult[] {
    const videos = this.repo.listVideos({ limit: 10000 })
    const results: RetentionApplyResult[] = []
    for (const v of videos) {
      if (v.status === 'analyzed' && v.localVideoPath) {
        results.push(this.applyPolicy(v.id))
      }
    }
    return results
  }
}
