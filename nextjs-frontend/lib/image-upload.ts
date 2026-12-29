/**
 * Below the 5 MiB of the API on purpose: a Vercel function refuses a request
 * body above 4.5 MB before the API sees it.
 */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export const IMAGE_TOO_LARGE_MESSAGE =
  "A imagem tem mais de 4 MB. Escolha um arquivo menor.";

/** Error message for a file that must not be sent, or null when it may be. */
export function imageSizeError(file: Pick<File, "size">): string | null {
  return file.size > MAX_IMAGE_BYTES ? IMAGE_TOO_LARGE_MESSAGE : null;
}
