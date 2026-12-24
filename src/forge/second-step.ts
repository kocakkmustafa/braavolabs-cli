import { t } from "./locale";

/**
 * GUV-01: the code at sign-in. The server answers a right password with 403 SECOND_STEP_REQUIRED and a handle when the
 * account asks for a code; the handle and the code then give the ordinary sign-in answer.
 *
 * The handle and the code live only in the variables of one sign-in. They are never saved, printed or put into an error.
 * A server without the second step never sends the question, so nothing here runs.
 */

/** Asks the person for a code. Undefined means the person gave up (Ctrl-C, closed input). */
export type AskCode = (notice: string) => Promise<string | undefined>;
export type Answer = { status: number; body: any };

/** The sign-in did not happen, for a reason that is said in one plain sentence. */
export class SignInStoppedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInStoppedError";
  }
}

/** The handle of a half-finished sign-in, or undefined when this is another answer. */
export function secondStepHandle({ status, body }: Answer): string | undefined {
  const handle = status === 403 && body?.code === "SECOND_STEP_REQUIRED" ? body.details?.secondStepHandle : undefined;
  return typeof handle === "string" && handle ? handle : undefined;
}

/**
 * Asks until the server takes a code, the sign-in runs out or the person gives up. `send` posts one code and throws only
 * when no answer came. Every other answer than the known ones goes back to the caller.
 */
export async function passSecondStep(
  handle: string,
  send: (body: { handle: string; code: string }) => Promise<Answer>,
  ask: AskCode | undefined,
  isNoAnswer: (error: unknown) => boolean,
): Promise<Answer> {
  if (!ask) throw new SignInStoppedError(t("This account also asks for a code at sign-in. Run braavo login in a terminal, where the code can be typed."));
  let notice = t("Enter the 6-digit code from your authenticator app, or a recovery code.");
  for (;;) {
    // One empty line may be a slip, the second one gives up too.
    let code = await ask(notice);
    if (code?.trim() === "") code = await ask(notice);
    code = code?.trim();
    if (!code) throw new SignInStoppedError(t("Sign-in cancelled. Nothing was changed."));
    let answer: Answer;
    try {
      answer = await send({ handle, code });
    } catch (error) {
      if (!isNoAnswer(error)) throw error;
      notice = t("No connection to the server. Enter the code again.");
      continue;
    }
    if (answer.body?.code === "SECOND_STEP_EXPIRED") throw new SignInStoppedError(t("This sign-in has run out. Start again: braavo login"));
    if (answer.body?.code === "SECOND_STEP_TOO_MANY") notice = t("Too many tries. Wait a while, or enter a recovery code now.");
    // The limit of the address counts every kind of code.
    else if (answer.status === 429) notice = t("Too many tries. Wait a while, then enter the code again.");
    // Also a 400 without a name: the server could not read what was typed.
    else if (answer.status === 400) notice = t("This code is not right or was already used. Enter a new one.");
    else if (answer.status >= 500 || answer.status === 408) notice = t("The server cannot check the code right now. Enter it again in a moment.");
    else return answer;
  }
}
