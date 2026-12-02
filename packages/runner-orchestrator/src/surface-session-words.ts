export class SurfaceSessionRefused extends Error {
	readonly reason: string;

	constructor(reason: string) {
		super(`Surface session could not start (${reason})`);
		this.name = "SurfaceSessionRefused";
		this.reason = reason;
	}
}

export const SURFACE_SESSION_NOT_STARTED_WORDS = "The assistant could not start. Reply to try again.";

const REFUSAL_WORDS: ReadonlyMap<string, string> = new Map([
	["no_sponsor", "Connect an AI model account in Settings to run this Surface session."],
	[
		"no_coding_executor",
		"No coding machine can run the coding model this work uses right now, so the assistant could not start. Reply to try again later, or start again with another model chosen under Coding & working in Settings.",
	],
	[
		"session_turn_limit",
		"The assistant has taken as many turns here as it can, so it could not start another. To continue, start a new track or session.",
	],
	[
		"no_member",
		"The person who asked for this is no longer a member of the company, so the assistant could not start. Write here yourself to continue.",
	],
]);

export function surfaceSessionNotStartedWords(error: unknown): string {
	return (
		(error instanceof SurfaceSessionRefused ? REFUSAL_WORDS.get(error.reason) : undefined) ??
		SURFACE_SESSION_NOT_STARTED_WORDS
	);
}
