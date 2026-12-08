export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const PUBLISH_CONFIRM = "发布";
export const AUTO_PUBLISH_CONFIRM = "开启自动发布";
