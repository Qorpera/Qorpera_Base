import { describe, expect, it } from "vitest";
import {
	cloudActionEffect,
	cloudActionReviewArgumentSha256,
	describeCloudAction,
	phoneCallCheck,
} from "../src/cloud-action-review.ts";
import type { CloudCompanyPathControl, CloudCompanyPathRpc } from "../src/cloud-company-path-gateway.ts";
import { CloudControlRpcRefused } from "../src/cloud-control-errors.ts";
import { CloudToolArgumentRefusal, CloudToolRefusal } from "../src/cloud-native-tool-boundary.ts";
import { cloudPhoneTools } from "../src/cloud-phone-tools.ts";
import { nativeToolAuthorityFixture } from "./fixtures/native-tool-authority-fixture.ts";

const { binding: BINDING, authority } = nativeToolAuthorityFixture();
const IDENTITY = authority.identity;
const COMPANY_ID = IDENTITY.companyId;
const RUN_ID = IDENTITY.runId;
const SESSION_ID = IDENTITY.sessionId;
const REVIEW_ID = "55555555-5555-4555-8555-555555555555";
const CALL_ID = "66666666-6666-4666-8666-666666666666";

function makeCallRecord(status: "queued" | "in_progress" | "ended") {
	return {
		callId: CALL_ID,
		companyId: COMPANY_ID,
		sessionId: SESSION_ID,
		agentName: "Co-Founder",
		voiceProvider: "xai",
		calleeKind: "business",
		name: "Acme Bakery",
		toE164: "+14155550199",
		toDisplay: "+1 (415) 555-0199",
		purpose: "Confirm pickup",
		status,
		...(status === "ended"
			? {
					outcome: "answered",
					endReason: "completed",
					endedAtMs: 1_700_000_045_000,
					durationMs: 42_000,
					summary: "Pickup confirmed for 3pm",
				}
			: {}),
		startedAtMs: 1_700_000_000_000,
		liveTranscript: "live",
		transferAvailable: true,
		transcript: [
			{ kind: "speech", seq: 1, speaker: "callee", text: "Acme Bakery, how can I help?", atMs: 1_700_000_003_000 },
		],
		questions: [],
		contextRequests: [],
	};
}

describe("cloudPhoneTools", () => {
	it("validates phone numbers, emergency blocklist, allowlist, and provider voices", () => {
		const control: CloudCompanyPathControl = {
			call: async () => ({}),
		};
		const [place] = cloudPhoneTools(BINDING, IDENTITY, control, { allowlist: "+1,+45" });

		expect(() =>
			place.parseArguments({
				operationKey: "k1",
				to: "911",
				purpose: "Help",
				instructions: "Call emergency",
			}),
		).toThrow(CloudToolArgumentRefusal);

		expect(() =>
			place.parseArguments({
				operationKey: "k1",
				to: "+442079460958",
				purpose: "UK call",
				instructions: "Ask hours",
			}),
		).toThrow(CloudToolArgumentRefusal);

		expect(() =>
			place.parseArguments({
				operationKey: "k1",
				to: "+4512345678",
				purpose: "Check hours",
				instructions: "Ask opening hours",
				voiceProvider: "xai",
				voice: "alloy",
			}),
		).toThrow(CloudToolArgumentRefusal);

		const parsed = place.parseArguments({
			operationKey: "call-dk-1",
			to: "+45 12 34 56 78",
			calleeName: "Bageriet",
			calleeKind: "business",
			purpose: "Confirm order",
			instructions: "Confirm order 42",
			voiceProvider: "xai",
			voice: "Ara",
			language: "da",
		}) as Record<string, unknown>;
		expect(parsed.toE164).toBe("+4512345678");
		expect(parsed.toDisplay).toBe("+45 12 34 56 78");
		expect(parsed.voice).toBe("ara");
		expect(parsed.language).toBe("da");
	});

	it("runs the two-stage terms acceptance then call confirmation and polling lifecycle", async () => {
		const calls: Array<{ method: CloudCompanyPathRpc; args: Record<string, unknown> }> = [];
		let termsAccepted = false;
		let getPollCount = 0;

		const control: CloudCompanyPathControl = {
			async call(method, args) {
				calls.push({ method, args });
				if (method === "qorpera_check_phone_call_terms") {
					expect(args.p_call_id).toBe("call-1");
					return { termsAccepted, hasTransferNumber: true, transferToDisplay: "+45 12 34 56 78" };
				}
				if (method === "qorpera_record_phone_call_terms_acceptance") {
					termsAccepted = true;
					return { accepted: true, termsVersion: "2026-12-01" };
				}
				if (method === "qorpera_place_phone_call") {
					return { status: "ok", call: makeCallRecord("queued") };
				}
				if (method === "qorpera_get_phone_call") {
					getPollCount += 1;
					return makeCallRecord(getPollCount >= 2 ? "ended" : "in_progress");
				}
				throw new Error(`Unexpected RPC ${method}`);
			},
		};

		const [place, read] = cloudPhoneTools(BINDING, IDENTITY, control, { pollIntervalMs: 50 });
		const ac = new AbortController();
		const baseCtx = {
			companyId: COMPANY_ID,
			runId: RUN_ID,
			callId: "tool-call-1",
			argumentSha256: "a".repeat(64),
			signal: ac.signal,
			identity: IDENTITY,
			actionReviewId: REVIEW_ID,
		};

		const parsed1 = place.parseArguments({
			operationKey: "call-1",
			to: "+14155550199",
			calleeName: "Acme Bakery",
			purpose: "Confirm pickup",
			instructions: "Ask when order 42 is ready",
			waitSeconds: 5,
		});
		const prepared1 = await place.prepare!(parsed1, baseCtx);
		expect(place.reviewIdentity!(prepared1)).toBe("phone-call-terms:2026-12-01");

		const termsDesc = describeCloudAction(place, prepared1);
		expect(termsDesc.details.phoneCallStage).toBe("terms");
		expect(termsDesc.title).toBe("Accept phone calling terms");

		const termsVerdict = phoneCallCheck(
			{ tool: place, parsed: prepared1 },
			{ decision: "allow", ruleIds: [], builtIn: "none", reason: "Requested by user", proposedRule: "allow calls" },
			new Set(),
		);
		expect(termsVerdict.decision).toBe("ask");
		expect(termsVerdict.builtIn).toBe("none");
		expect(termsVerdict.proposedRule).toBeNull();

		const termsExec = await place.execute(prepared1, baseCtx);
		expect(termsExec.kind).toBe("text");
		expect(JSON.parse(termsExec.value as string).status).toBe("terms_accepted");

		const prepared2 = await place.prepare!(parsed1, baseCtx);
		expect(place.reviewIdentity!(prepared2)).toBe("phone-call-confirm:call-1");

		const callDesc = describeCloudAction(place, prepared2);
		expect(callDesc.title).toBe("Call Acme Bakery?");
		expect(callDesc.target).toBe("+1 (415) 555-0199");
		expect(callDesc.details.phoneCallStage).toBe("call");
		expect(callDesc.details.purpose).toBe("Confirm pickup");

		const deniedVerdict = phoneCallCheck(
			{ tool: place, parsed: prepared2 },
			{ decision: "deny", ruleIds: [], builtIn: "not_requested", reason: "Outside instruction", proposedRule: null },
			new Set(),
		);
		expect(deniedVerdict.decision).toBe("deny");

		await expect(place.execute(prepared2, { ...baseCtx, actionReviewId: undefined })).rejects.toThrow(
			CloudToolRefusal,
		);

		const placedExec = await place.execute(prepared2, baseCtx);
		const placedJson = JSON.parse(placedExec.value as string);
		expect(placedJson.status).toBe("ended");
		expect(placedJson.outcome).toBe("answered");
		expect(placedJson.stillActive).toBe(false);
		expect(getPollCount).toBe(2);
		const placeRpcArgs = calls.find((entry) => entry.method === "qorpera_place_phone_call")?.args as {
			p_request?: { argumentSha256?: string };
		};
		expect(placeRpcArgs.p_request?.argumentSha256).toBe(
			cloudActionReviewArgumentSha256(baseCtx.argumentSha256, "phone-call-confirm:call-1"),
		);

		expect(cloudActionEffect(place, prepared2)).toBe("external");
		expect(cloudActionEffect(read, { callId: CALL_ID, waitSeconds: 0 })).toBe("read");

		const readParsed = read.parseArguments({ callId: CALL_ID });
		const readExec = await read.execute(readParsed, baseCtx);
		expect(JSON.parse(readExec.value as string).callId).toBe(CALL_ID);
		expect(calls.map((entry) => entry.method)).toEqual([
			"qorpera_check_phone_call_terms",
			"qorpera_record_phone_call_terms_acceptance",
			"qorpera_check_phone_call_terms",
			"qorpera_place_phone_call",
			"qorpera_get_phone_call",
			"qorpera_get_phone_call",
			"qorpera_get_phone_call",
		]);
	});

	it("says before a card that no call can be placed, and that nobody was called only at the call", async () => {
		const refuse = async (): Promise<never> => {
			throw new CloudControlRpcRefused("0A000", "Phone calls cannot be placed here yet");
		};
		const [place] = cloudPhoneTools(BINDING, IDENTITY, { call: refuse });
		const context = {
			companyId: COMPANY_ID,
			runId: RUN_ID,
			callId: "tool-call-none",
			argumentSha256: "c".repeat(64),
			signal: new AbortController().signal,
			identity: IDENTITY,
			actionReviewId: REVIEW_ID,
		};
		const parsed = place.parseArguments({
			operationKey: "call-none",
			to: "+14155550199",
			purpose: "Confirm pickup",
			instructions: "Ask when order 42 is ready",
		});
		await expect(place.prepare!(parsed, context)).rejects.toThrow(
			new CloudToolRefusal("NOT_AVAILABLE: Phone calls cannot be placed here yet"),
		);
		await expect(place.execute(parsed, context)).rejects.toThrow(
			new CloudToolRefusal("NOT_AVAILABLE: Nobody was called. Phone calls cannot be placed here yet"),
		);
	});

	it("recovers cleanly when a different approver has not yet accepted phone calling terms", async () => {
		const approverId = "77777777-7777-4777-8777-777777777777";
		const termChecks: Array<string | undefined> = [];
		let approverAccepted = false;

		const control: CloudCompanyPathControl = {
			async call(method, args) {
				if (method === "qorpera_check_phone_call_terms") {
					const userId = typeof args.p_user_id === "string" ? args.p_user_id : undefined;
					termChecks.push(userId);
					return {
						termsAccepted: userId === approverId ? approverAccepted : true,
						hasTransferNumber: true,
						transferToDisplay: "+45 12 34 56 78",
					};
				}
				if (method === "qorpera_record_phone_call_terms_acceptance") {
					approverAccepted = true;
					return { accepted: true, termsVersion: "2026-12-01", acceptedByUserId: approverId };
				}
				if (method === "qorpera_place_phone_call") {
					if (!approverAccepted) {
						return { status: "terms_required", termsVersion: "2026-12-01", approverUserId: approverId };
					}
					return { status: "ok", call: makeCallRecord("ended") };
				}
				throw new Error(`Unexpected RPC ${method}`);
			},
		};

		const [place] = cloudPhoneTools(BINDING, IDENTITY, control, { pollIntervalMs: 50 });
		const ac = new AbortController();
		const baseCtx = {
			companyId: COMPANY_ID,
			runId: RUN_ID,
			callId: "tool-call-split",
			argumentSha256: "b".repeat(64),
			signal: ac.signal,
			identity: IDENTITY,
			actionReviewId: REVIEW_ID,
		};

		const parsed = place.parseArguments({
			operationKey: "call-split-1",
			to: "+14155550199",
			calleeName: "Acme Bakery",
			purpose: "Confirm pickup",
			instructions: "Ask when order 42 is ready",
			waitSeconds: 0,
		});

		const preparedCall1 = await place.prepare!(parsed, baseCtx);
		expect(place.reviewIdentity!(preparedCall1)).toBe("phone-call-confirm:call-split-1");
		const firstAttempt = await place.execute(preparedCall1, baseCtx);
		expect(JSON.parse(firstAttempt.value as string).status).toBe("terms_required");

		const preparedTerms = await place.prepare!(parsed, baseCtx);
		expect(place.reviewIdentity!(preparedTerms)).toBe("phone-call-terms:2026-12-01");
		const termsResult = await place.execute(preparedTerms, baseCtx);
		expect(JSON.parse(termsResult.value as string).status).toBe("terms_accepted");

		const preparedCall2 = await place.prepare!(parsed, baseCtx);
		expect(place.reviewIdentity!(preparedCall2)).toBe("phone-call-confirm:call-split-1");
		const finalResult = await place.execute(preparedCall2, baseCtx);
		expect(JSON.parse(finalResult.value as string).status).toBe("ended");
		expect(termChecks).toEqual([undefined, approverId, approverId]);
	});

	it("proceeds to call confirmation when an owner accepts terms on behalf of an unaccepted requester", async () => {
		const ownerId = "88888888-8888-4888-8888-888888888888";
		const termChecks: Array<string | undefined> = [];
		let ownerAccepted = false;

		const control: CloudCompanyPathControl = {
			async call(method, args) {
				if (method === "qorpera_check_phone_call_terms") {
					const userId = typeof args.p_user_id === "string" ? args.p_user_id : undefined;
					termChecks.push(userId);
					return {
						termsAccepted: userId === ownerId ? ownerAccepted : false,
						hasTransferNumber: true,
						transferToDisplay: "+45 22 22 22 22",
					};
				}
				if (method === "qorpera_record_phone_call_terms_acceptance") {
					ownerAccepted = true;
					return { accepted: true, termsVersion: "2026-12-01", acceptedByUserId: ownerId };
				}
				if (method === "qorpera_place_phone_call") {
					return { status: "ok", call: makeCallRecord("ended") };
				}
				throw new Error(`Unexpected RPC ${method}`);
			},
		};

		const [place] = cloudPhoneTools(BINDING, IDENTITY, control, { pollIntervalMs: 50 });
		const ac = new AbortController();
		const baseCtx = {
			companyId: COMPANY_ID,
			runId: RUN_ID,
			callId: "tool-call-owner-terms",
			argumentSha256: "c".repeat(64),
			signal: ac.signal,
			identity: IDENTITY,
			actionReviewId: REVIEW_ID,
		};

		const parsed = place.parseArguments({
			operationKey: "call-owner-terms-1",
			to: "+14155550199",
			calleeName: "Acme Bakery",
			purpose: "Confirm pickup",
			instructions: "Ask when order 42 is ready",
			waitSeconds: 0,
		});

		const preparedTerms = await place.prepare!(parsed, baseCtx);
		expect(place.reviewIdentity!(preparedTerms)).toBe("phone-call-terms:2026-12-01");
		const termsResult = await place.execute(preparedTerms, baseCtx);
		expect(JSON.parse(termsResult.value as string).status).toBe("terms_accepted");

		const preparedCall = await place.prepare!(parsed, baseCtx);
		expect(place.reviewIdentity!(preparedCall)).toBe("phone-call-confirm:call-owner-terms-1");
		const callResult = await place.execute(preparedCall, baseCtx);
		expect(JSON.parse(callResult.value as string).status).toBe("ended");
		expect(termChecks).toEqual([undefined, ownerId]);
	});
});
