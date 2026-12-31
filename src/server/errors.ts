// 画面に理由を返してよい例外（入力の誤り、見つからない、など）。
// メッセージは画面にそのまま出るので英語で書く。

export class UserError extends Error {
  override name = "UserError";
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}
