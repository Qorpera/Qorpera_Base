import { CloudModelLoginUpkeep } from "@qorpera/runtime/cloud-model-login-upkeep";
import { markCloudVaultDatabaseFailure } from "@qorpera/runtime/cloud-vault-database-failure";
import { DatabaseError } from "pg";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
	vi.useRealTimers();
});

function vault(
	outcomes: ReadonlyArray<"renewed" | "failed" | "none" | Error>,
	revocations: ReadonlyArray<"revoked" | "failed" | "none" | Error> = ["none"],
) {
	let call = 0;
	let revocation = 0;
	return {
		revokeUnused: vi.fn(async (_signal: AbortSignal): Promise<"revoked" | "failed" | "none"> => {
			const outcome = revocations[Math.min(revocation, revocations.length - 1)];
			revocation += 1;
			if (outcome instanceof Error) throw outcome;
			return outcome ?? "none";
		}),
		renewIdle: vi.fn(async (_signal: AbortSignal): Promise<"renewed" | "failed" | "none"> => {
			const outcome = outcomes[Math.min(call, outcomes.length - 1)];
			call += 1;
			if (outcome instanceof Error) throw outcome;
			return outcome ?? "none";
		}),
		recordAccounts: vi.fn(async (_signal: AbortSignal) => 0),
		switchOffReplacedNodeLogins: vi.fn(async (_signal: AbortSignal) => ({ switchedOff: 0, waiting: 0, refused: 0 })),
	};
}

it("renews due logins one at a time until none is left, past a failed one", async () => {
	const logins = vault(["renewed", "failed", "renewed", "none"]);
	await new CloudModelLoginUpkeep({ vault: logins }).pass();
	expect(logins.renewIdle).toHaveBeenCalledTimes(4);
	expect(logins.renewIdle).toHaveBeenCalledWith(expect.any(AbortSignal));
});

it("stops a pass after an error or twelve renewals, and logs only that it stopped and the error's class", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const failing = vault([new Error("login 6f0c private detail")]);
	await new CloudModelLoginUpkeep({ vault: failing }).pass();
	expect(failing.renewIdle).toHaveBeenCalledTimes(1);
	expect(log).toHaveBeenCalledExactlyOnceWith(
		"Model login upkeep: a pass stopped on an error (class: other); the next pass tries again.",
	);
	// A lost database session names its SQLSTATE, never the server's words.
	log.mockClear();
	const ended = Object.assign(new DatabaseError("terminating connection login 6f0c", 0, "error"), {
		code: "57P01",
		severity: "FATAL",
	});
	await new CloudModelLoginUpkeep({ vault: vault([markCloudVaultDatabaseFailure(ended) as Error]) }).pass();
	expect(log).toHaveBeenCalledExactlyOnceWith(
		"Model login upkeep: a pass stopped on an error (class: 57P01); the next pass tries again.",
	);
	expect(log.mock.calls.flat().join("\n")).not.toContain("6f0c");
	log.mockRestore();
	const busy = vault(["renewed"]);
	await new CloudModelLoginUpkeep({ vault: busy }).pass();
	expect(busy.renewIdle).toHaveBeenCalledTimes(12);
});

it("records accounts and switches off replaced node logins before renewing, and logs only facts", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const logins = vault(["none"]);
	const order: string[] = [];
	logins.recordAccounts.mockImplementation(async () => {
		order.push("accounts");
		return 1;
	});
	logins.switchOffReplacedNodeLogins.mockImplementation(async () => {
		order.push("switch-off");
		return { switchedOff: 2, waiting: 1, refused: 0 };
	});
	logins.renewIdle.mockImplementation(async () => {
		order.push("renew");
		return "none";
	});
	await new CloudModelLoginUpkeep({ vault: logins }).pass();
	expect(order).toEqual(["accounts", "switch-off", "renew"]);
	expect(log).toHaveBeenCalledExactlyOnceWith(
		"Model login upkeep: switched off 2 old node login(s) the vault replaced.",
	);

	// A failing part is logged by fact only, and the rest of the pass still runs.
	log.mockClear();
	logins.recordAccounts.mockRejectedValueOnce(new Error("login 6f0c private detail"));
	logins.switchOffReplacedNodeLogins.mockRejectedValueOnce(new Error("member private detail"));
	order.length = 0;
	await new CloudModelLoginUpkeep({ vault: logins }).pass();
	expect(order).toEqual(["renew"]);
	expect(log.mock.calls).toEqual([
		["Model login upkeep: recording login accounts failed (class: other); the next pass tries again."],
		["Model login upkeep: the switch-off pass failed (class: other); the next pass tries again."],
	]);
	log.mockRestore();
});

it("runs a pass after the first wait and then every pass, until closed", async () => {
	vi.useFakeTimers();
	const logins = vault(["none"]);
	const upkeep = new CloudModelLoginUpkeep({ vault: logins, passEveryMs: 1000, firstPassMs: 200 });
	upkeep.start();
	upkeep.start();
	await vi.advanceTimersByTimeAsync(199);
	expect(logins.renewIdle).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(logins.renewIdle).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(1000);
	expect(logins.renewIdle).toHaveBeenCalledTimes(2);
	await upkeep.close();
	await vi.advanceTimersByTimeAsync(5000);
	expect(logins.renewIdle).toHaveBeenCalledTimes(2);
	upkeep.start();
	await vi.advanceTimersByTimeAsync(5000);
	expect(logins.renewIdle).toHaveBeenCalledTimes(2);
});

it("ends unused ChatGPT plan logins after the renewals, at most four a pass, and stops at the first that does not end", async () => {
	const logins = vault(["none"], ["revoked", "revoked", "revoked", "revoked", "revoked"]);
	await new CloudModelLoginUpkeep({ vault: logins }).pass();
	expect(logins.renewIdle).toHaveBeenCalledTimes(1);
	expect(logins.revokeUnused).toHaveBeenCalledTimes(4);
	expect(logins.revokeUnused.mock.invocationCallOrder[0]).toBeGreaterThan(
		logins.renewIdle.mock.invocationCallOrder[0] ?? 0,
	);
	const failing = vault(["none"], ["revoked", "failed", "revoked"]);
	await new CloudModelLoginUpkeep({ vault: failing }).pass();
	expect(failing.revokeUnused).toHaveBeenCalledTimes(2);
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const broken = vault(["none"], [new Error("login 6f0c private detail")]);
	await new CloudModelLoginUpkeep({ vault: broken }).pass();
	expect(log).toHaveBeenCalledExactlyOnceWith(
		"Model login upkeep: ending an unused ChatGPT plan login failed (class: other); the next pass tries again.",
	);
	log.mockRestore();
});

it("reads due usage rechecks in a pass until none is due, and stops on a failure with only its class logged", async () => {
	const logins = vault(["none"]);
	const outcomes: Array<"read" | "none" | Error> = ["read", "read", "none"];
	const usage = {
		recheck: vi.fn(async (_signal: AbortSignal): Promise<"read" | "none"> => {
			const outcome = outcomes.shift() ?? "none";
			if (outcome instanceof Error) throw outcome;
			return outcome;
		}),
	};
	await new CloudModelLoginUpkeep({ vault: logins, usage }).pass();
	expect(usage.recheck).toHaveBeenCalledTimes(3);
	expect(usage.recheck).toHaveBeenCalledWith(expect.any(AbortSignal));
	// At most four in one pass.
	usage.recheck.mockClear();
	outcomes.push("read", "read", "read", "read", "read");
	await new CloudModelLoginUpkeep({ vault: logins, usage }).pass();
	expect(usage.recheck).toHaveBeenCalledTimes(4);
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
	usage.recheck.mockClear();
	outcomes.splice(0, outcomes.length, new Error("login 6f0c private detail"), "read");
	await new CloudModelLoginUpkeep({ vault: logins, usage }).pass();
	expect(usage.recheck).toHaveBeenCalledTimes(1);
	expect(log).toHaveBeenCalledExactlyOnceWith(
		"Model login upkeep: a usage recheck failed (class: other); the next pass tries again.",
	);
	log.mockRestore();
});

it("reads due plans after the rechecks, also when a recheck failed, and logs a failure by its class only", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const usage = {
		recheck: vi.fn(async (): Promise<"read" | "none"> => {
			throw new Error("login 6f0c private detail");
		}),
		readPlan: vi.fn<() => Promise<"read" | "none">>().mockResolvedValueOnce("read").mockResolvedValue("none"),
	};
	await new CloudModelLoginUpkeep({ vault: vault(["none"]), usage }).pass();
	expect(usage.readPlan).toHaveBeenCalledTimes(2);
	usage.recheck.mockResolvedValue("none");
	usage.readPlan.mockRejectedValue(new Error("login 6f0c private detail"));
	log.mockClear();
	await new CloudModelLoginUpkeep({ vault: vault(["none"]), usage }).pass();
	expect(log).toHaveBeenCalledExactlyOnceWith(
		"Model login upkeep: a plan reading failed (class: other); the next pass tries again.",
	);
	log.mockRestore();
});

it("aborts an in-flight upkeep call promptly when close() is called", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
	try {
		const logins = vault(["none"]);
		let receivedSignal: AbortSignal | undefined;
		logins.recordAccounts.mockImplementationOnce(
			(signal: AbortSignal) =>
				new Promise<number>((_resolve, reject) => {
					receivedSignal = signal;
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
		);
		const upkeep = new CloudModelLoginUpkeep({ vault: logins, firstPassMs: 5, passEveryMs: 60_000 });
		upkeep.start();
		await vi.waitFor(() => expect(receivedSignal).toBeDefined());
		expect(receivedSignal!.aborted).toBe(false);
		await upkeep.close();
		expect(receivedSignal!.aborted).toBe(true);
		expect(logins.switchOffReplacedNodeLogins).not.toHaveBeenCalled();
	} finally {
		log.mockRestore();
	}
});
