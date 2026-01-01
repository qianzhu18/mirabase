/**
 * Input options for every ffmpeg / ffprobe call that opens an uploaded file. They go before the input, and for ffprobe
 * before the file name.
 *
 * - `-protocol_whitelist file`: the input and anything it refers to is read from local files only, never over the
 *   network or through `concat:`, `subfile:`, `data:` and the like.
 * - `-format_whitelist`: only containers that hold media are opened. Playlist and script formats (HLS, DASH, concat)
 *   name other files, so a crafted "recording" could make ffmpeg read another local media file; they are not listed.
 *
 * ffmpeg's own safeguards (playlists detected by extension only, `safe` concat) depend on its version; these do not.
 * An entry matches any name of a demuxer, so `mov` covers mp4, m4a, 3gp, HEIC and AVIF. The video path
 * (`adapters/video.ts`) has its own, narrower list.
 */
const LOCAL_FILES_ONLY = ["-protocol_whitelist", "file"] as const

/**
 * Recordings, and the containers a video's audio track is read from: uploads named `.m4a` or `.webm` are often video,
 * and the format is detected from content, not from the name.
 */
export const MEDIA_INPUT_RESTRICTIONS: readonly string[] = [
  ...LOCAL_FILES_ONLY,
  "-format_whitelist",
  "mov,mp3,wav,w64,aac,loas,flac,ogg,amr,amrnb,amrwb,matroska,webm,aiff,caf,ac3,eac3,avi,flv,asf,mpeg,mpegts",
]

/** Still images. `image2` is the single-file image demuxer ffmpeg picks from an image extension. */
export const IMAGE_INPUT_RESTRICTIONS: readonly string[] = [
  ...LOCAL_FILES_ONLY,
  "-format_whitelist",
  "image2,png_pipe,apng,jpeg_pipe,mjpeg,webp_pipe,gif,bmp_pipe,tiff_pipe,mov",
]
