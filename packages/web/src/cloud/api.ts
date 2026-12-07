import type { MemberPhoneSettings, PhoneCallControlAction, PhoneCallRecord } from "@qorpera/contracts";
import { withAbortScopes } from "./abort-scope.ts";
import { type MemberAppLayout, type MemberAppLayoutRead, parseMemberAppLayoutRead } from "./app-groups.ts";
import type { Cloud } from "./client.ts";
import {
	type CodingSession,
	type CodingSessionLogins,
	type CodingSessionRead,
	parseCodingSession,
	parseCodingSessionLogins,
	parseCodingSessionRead,
	parseCodingSessions,
} from "./coding-session.ts";
import { CompanyFoundingApi, type FoundingTableEntry } from "./company-founding.ts";
import {
	COMPANY_LOGO_BUCKET,
	type CompanyLogo,
	type CompanyLogoChange,
	isCompanyLogoName,
	parseCompanyLogoChange,
	parseCompanyLogos,
} from "./company-logos.ts";
import {
	type FoundingPresenceHandle,
	type FoundingPresenceListener,
	joinFoundingPresence,
} from "./founding-presence.ts";
import {
	type CompanyGoodWill,
	type MyGoodWill,
	readCompanyGoodWill,
	readMyGoodWill,
	startGoodWillCard,
} from "./good-will.ts";
import {
	isMemberPictureName,
	MEMBER_PICTURE_BUCKET,
	type MemberPicture,
	type MemberPictureChange,
	type MemberPictureObject,
	parseMemberPictureChange,
	parseMemberPictureObjects,
	parseMemberPictures,
} from "./member-pictures.ts";
import { listMemberMentions, type MemberMentions, markMentionsSeen } from "./mentions.ts";
import { castDecisionVote, listCompanyOpenDecisions, listOpenDecisions, type OpenDecision } from "./open-decisions.ts";
import { listOpenQuestions, type OpenQuestion } from "./open-questions.ts";
import { type HostedCompanyOrganization, parseHostedCompanyOrganization } from "./organization.ts";
import { collectPages, type PageCursor } from "./pagination.ts";
import {
	type AgentThreadHandle,
	parseAccountMatch,
	parseAgentThreadHandle,
	parseCompanyFile,
	parseCompanyTimeZone,
	parseEvents,
	parseFriends,
	parseIncomingInvitations,
	parseInvitation,
	parsePausedRunMove,
	parsePendingSessionInputs,
	parseProfiles,
	parseRoomDeliveryRetry,
	parseRunRecovery,
	parseRunResolution,
	parseSessionInputReceipt,
	parseSessionPage,
	parseStaffExecutionActivity,
	parseStaffList,
	parseStaffSessionHandle,
	parseTeam,
	parseWorkerRunControl,
	UUID_PATTERN,
} from "./parse.ts";
import {
	acceptPhoneCallTerms,
	answerPhoneCallQuestion,
	controlPhoneCall,
	downloadPhoneCallRecording,
	getMemberPhoneSettings,
	listSessionPhoneCalls,
	type PhoneCallContextResolutionResult,
	type PhoneCallControlResult,
	type PhoneCallQuestionAnswerResult,
	resolvePhoneCallContext,
	setMemberPhoneNumber,
} from "./phone-calls.ts";
import { type CloudPresenceHandle, joinCompanyPresence, type PresenceHealth, type PresenceMember } from "./presence.ts";
import {
	type FolderProposalPage,
	type FolderProposalStatus,
	parseFolderProposalDiscard,
	parseFolderProposalPage,
} from "./proposals.ts";
import type { MessageQuote } from "./quotes.ts";
import type { RealtimePhase } from "./realtime.ts";
import {
	type ActionReviewAnswer,
	type ActionReviewReceipt,
	listWaitingApprovals,
	parseActionReviewReceipt,
	type WaitingApproval,
} from "./review-rules.ts";
import {
	listRoomDrafts,
	putRoomDraft,
	type RoomDraft,
	type RoomDraftSubscription,
	type RoomDraftWrite,
	subscribeRoomDrafts,
} from "./room-drafts.ts";
import { listScreensInUse, type ScreensInUse } from "./screens-in-use.ts";
import { type CompanySidebar, parseCompanySidebar, type SidebarRequest } from "./sidebar.ts";
import { type Leaderboard, markOnline, readLeaderboard, setLeaderboardHidden } from "./social.ts";
import {
	parseSurfaceRailLayoutRead,
	type SurfaceRailLayout,
	type SurfaceRailLayoutRead,
} from "./surface-rail-layout.ts";
import type {
	HostedAccountMatch,
	HostedCompanyFile,
	HostedFriend,
	HostedIncomingProfileInvitation,
	HostedProfile,
	HostedProfileInvitation,
	HostedProfileRole,
	HostedProfileTeam,
	HostedRunRecovery,
	HostedSession,
	HostedSessionEvent,
	HostedStaffAgent,
	HostedStaffExecutionActivity,
	JsonValue,
	PendingSessionInputPage,
	SessionInputReceipt,
	StaffSessionHandle,
	WorkerRunControl,
} from "./types.ts";
import { listWaitingWork, type WaitingWork } from "./waiting-work.ts";

function requiredUuid(value: string, label: string): string {
	if (!UUID_PATTERN.test(value)) throw new Error(`${label} must be a UUID`);
	return value;
}

export const SESSION_PROMPT_SCHEMA = "qorpera.session-prompt/v1";

const SECRET_CAPTURE_TIMEOUT_MS = 20_000;

export class CloudApi {
	readonly cloud: Cloud;

	constructor(cloud: Cloud) {
		this.cloud = cloud;
	}

	#rpc(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
		return signal ? this.cloud.rpc(name, args, signal) : this.cloud.rpc(name, args);
	}

	listProfiles(signal?: AbortSignal): Promise<HostedProfile[]> {
		return signal
			? this.cloud.rpc("qorpera_list_hosted_profiles", {}, signal).then(parseProfiles)
			: this.cloud.rpc("qorpera_list_hosted_profiles").then(parseProfiles);
	}

	getCompanyGoodWill(profileId: string): Promise<CompanyGoodWill> {
		return readCompanyGoodWill(this.cloud, requiredUuid(profileId, "Profile id"));
	}

	getMyGoodWill(): Promise<MyGoodWill> {
		return readMyGoodWill(this.cloud);
	}

	startGoodWillCard(profileId: string): Promise<string> {
		return startGoodWillCard(this.cloud, requiredUuid(profileId, "Profile id"));
	}

	companyWaitingForHours(profileId: string, signal?: AbortSignal): Promise<boolean> {
		return this.#rpc(
			"qorpera_company_waiting_for_hours",
			{ p_profile_id: requiredUuid(profileId, "Profile id") },
			signal,
		).then((value) => value === true);
	}

	workerRunControl(runId: string): Promise<WorkerRunControl> {
		const id = requiredUuid(runId, "Run id");
		return this.cloud
			.rpc("qorpera_get_worker_run_control", { p_run_id: id })
			.then((value) => parseWorkerRunControl(value, id));
	}

	stopWorkerRun(runId: string): Promise<WorkerRunControl> {
		const id = requiredUuid(runId, "Run id");
		return this.cloud
			.rpc("qorpera_cancel_worker_run", { p_run_id: id })
			.then((value) => parseWorkerRunControl(value, id));
	}

	listIncomingInvitations(): Promise<HostedIncomingProfileInvitation[]> {
		return this.cloud.rpc("qorpera_list_profile_invitations").then(parseIncomingInvitations);
	}

	async acceptInvitation(invitationId: string): Promise<void> {
		await this.cloud.rpc("qorpera_accept_profile_invitation", {
			p_invitation_id: requiredUuid(invitationId, "Invitation id"),
		});
	}

	async declineInvitation(invitationId: string): Promise<void> {
		await this.cloud.rpc("qorpera_decline_profile_invitation", {
			p_invitation_id: requiredUuid(invitationId, "Invitation id"),
		});
	}

	companyFoundingAvailable(): Promise<boolean> {
		return new CompanyFoundingApi(this.cloud).available();
	}

	listCompanyFoundings(): Promise<FoundingTableEntry[]> {
		return new CompanyFoundingApi(this.cloud).list();
	}

	listFriends(): Promise<HostedFriend[]> {
		return this.cloud.rpc("qorpera_list_friends").then(parseFriends);
	}

	findAccountByEmail(email: string): Promise<HostedAccountMatch | null> {
		return this.cloud
			.rpc("qorpera_find_account_by_email", { p_email: email.trim().toLowerCase() })
			.then(parseAccountMatch);
	}

	async sendFriendRequest(email: string): Promise<void> {
		await this.cloud.rpc("qorpera_send_friend_request", { p_email: email.trim().toLowerCase() });
	}

	async respondFriendRequest(userId: string, accept: boolean): Promise<void> {
		await this.cloud.rpc("qorpera_respond_friend_request", {
			p_user_id: requiredUuid(userId, "Account id"),
			p_accept: accept,
		});
	}

	async removeFriend(userId: string): Promise<void> {
		await this.cloud.rpc("qorpera_remove_friend", { p_user_id: requiredUuid(userId, "Account id") });
	}

	markOnline(): Promise<void> {
		return markOnline(this.cloud);
	}

	getFriendsLeaderboard(): Promise<Leaderboard> {
		return readLeaderboard(this.cloud);
	}

	setLeaderboardHidden(hidden: boolean): Promise<void> {
		return setLeaderboardHidden(this.cloud, hidden);
	}

	listMemberPictures(userIds: readonly string[]): Promise<MemberPicture[]> {
		if (userIds.length > 200) throw new Error("Ask for at most 200 pictures at a time.");
		return this.cloud
			.rpc("qorpera_member_pictures", { p_user_ids: userIds.map((userId) => requiredUuid(userId, "Account id")) })
			.then(parseMemberPictures);
	}

	async uploadMemberPicture(objectName: string, picture: Blob): Promise<boolean> {
		if (!isMemberPictureName(objectName)) throw new Error("Invalid picture name.");
		const { error } = await this.cloud.supabase.storage.from(MEMBER_PICTURE_BUCKET).upload(objectName, picture, {
			contentType: picture.type,
			cacheControl: "31536000",
			upsert: false,
		});
		if (!error) return true;
		if (error.statusCode === "409" || /already exists/i.test(error.message)) return false;
		throw error;
	}

	ownMemberPictureObjects(): Promise<MemberPictureObject[]> {
		return this.cloud.rpc("qorpera_own_member_picture_objects").then(parseMemberPictureObjects);
	}

	async downloadMemberPicture(objectName: string): Promise<Blob> {
		if (!isMemberPictureName(objectName)) throw new Error("Invalid picture name.");
		const { data, error } = await this.cloud.supabase.storage.from(MEMBER_PICTURE_BUCKET).download(objectName);
		if (error || !data) throw error ?? new Error("The picture is unavailable.");
		return data;
	}

	async deleteMemberPicture(objectName: string): Promise<void> {
		if (!isMemberPictureName(objectName)) throw new Error("Invalid picture name.");
		const { error } = await this.cloud.supabase.storage.from(MEMBER_PICTURE_BUCKET).remove([objectName]);
		if (error) throw error;
	}

	listCompanyLogos(profileIds: readonly string[]): Promise<CompanyLogo[]> {
		if (profileIds.length > 200) throw new Error("Ask for at most 200 logos at a time.");
		return this.cloud
			.rpc("qorpera_company_logos", { p_profile_ids: profileIds.map((id) => requiredUuid(id, "Company id")) })
			.then(parseCompanyLogos);
	}

	async uploadCompanyLogo(objectName: string, picture: Blob): Promise<boolean> {
		if (!isCompanyLogoName(objectName)) throw new Error("Invalid logo name.");
		const { error } = await this.cloud.supabase.storage.from(COMPANY_LOGO_BUCKET).upload(objectName, picture, {
			contentType: "image/png",
			cacheControl: "31536000",
			upsert: false,
		});
		if (!error) return true;
		if (error.statusCode === "409" || /already exists/i.test(error.message)) return false;
		throw error;
	}

	async listCompanyLogoObjects(profileId: string): Promise<{ objectName: string; createdAt: number }[]> {
		const folder = requiredUuid(profileId, "Company id").toLowerCase();
		const { data, error } = await this.cloud.supabase.storage.from(COMPANY_LOGO_BUCKET).list(folder, { limit: 100 });
		if (error) throw error;
		return (data ?? []).flatMap((item) => {
			const objectName = `${folder}/${item.name}`;
			if (!isCompanyLogoName(objectName, folder)) return [];
			const createdAt = Date.parse(item.created_at ?? "");
			return [{ objectName, createdAt: Number.isFinite(createdAt) ? createdAt : 0 }];
		});
	}

	async downloadCompanyLogo(objectName: string): Promise<Blob> {
		if (!isCompanyLogoName(objectName)) throw new Error("Invalid logo name.");
		const { data, error } = await this.cloud.supabase.storage.from(COMPANY_LOGO_BUCKET).download(objectName);
		if (error || !data) throw error ?? new Error("The logo is unavailable.");
		return data;
	}

	async deleteCompanyLogo(objectName: string): Promise<void> {
		if (!isCompanyLogoName(objectName)) throw new Error("Invalid logo name.");
		const { error } = await this.cloud.supabase.storage.from(COMPANY_LOGO_BUCKET).remove([objectName]);
		if (error) throw error;
	}

	publishCompanyLogo(profileId: string, objectName: string | null): Promise<CompanyLogoChange> {
		if (objectName !== null && !isCompanyLogoName(objectName, profileId)) throw new Error("Invalid logo name.");
		return this.cloud
			.rpc("qorpera_publish_company_logo", {
				p_profile_id: requiredUuid(profileId, "Company id"),
				p_object_name: objectName,
			})
			.then(parseCompanyLogoChange);
	}

	setMemberPicture(objectName: string): Promise<MemberPictureChange> {
		if (!isMemberPictureName(objectName)) throw new Error("Invalid picture name.");
		return this.cloud.rpc("qorpera_set_member_picture", { p_object_name: objectName }).then(parseMemberPictureChange);
	}

	clearMemberPicture(): Promise<MemberPictureChange> {
		return this.cloud.rpc("qorpera_clear_member_picture").then(parseMemberPictureChange);
	}

	getTeam(profileId: string, signal?: AbortSignal): Promise<HostedProfileTeam> {
		return this.#rpc(
			"qorpera_profile_team_info",
			{ p_profile_id: requiredUuid(profileId, "Profile id") },
			signal,
		).then(parseTeam);
	}

	ensureCompanyTimeZone(profileId: string, timeZone: string): Promise<string> {
		return this.cloud
			.rpc("qorpera_ensure_company_time_zone", {
				p_profile_id: requiredUuid(profileId, "Profile id"),
				p_time_zone: timeZone,
			})
			.then(parseCompanyTimeZone);
	}

	addPendingSpectators(profileId: string, emails: readonly string[]): Promise<string[]> {
		return this.cloud
			.rpc("qorpera_add_pending_spectators", {
				p_profile_id: requiredUuid(profileId, "Profile id"),
				p_emails: [...emails],
			})
			.then(parseEmails);
	}

	listPendingSpectators(profileId: string): Promise<string[]> {
		return this.cloud
			.rpc("qorpera_list_pending_spectators", { p_profile_id: requiredUuid(profileId, "Profile id") })
			.then(parseEmails);
	}

	invitePendingSpectators(profileId: string): Promise<string[]> {
		return this.cloud
			.rpc("qorpera_invite_pending_spectators", { p_profile_id: requiredUuid(profileId, "Profile id") })
			.then(parseEmails);
	}

	inviteMember(
		profileId: string,
		email: string,
		memberRole: Exclude<HostedProfileRole, "owner">,
	): Promise<HostedProfileInvitation> {
		return this.cloud
			.rpc("qorpera_invite_profile_member", {
				p_profile_id: requiredUuid(profileId, "Profile id"),
				p_email: email.trim().toLowerCase(),
				p_role: memberRole,
			})
			.then(parseInvitation);
	}

	async cancelInvitation(profileId: string, invitationId: string): Promise<void> {
		await this.cloud.rpc("qorpera_cancel_profile_invitation", {
			p_profile_id: requiredUuid(profileId, "Profile id"),
			p_invitation_id: requiredUuid(invitationId, "Invitation id"),
		});
	}

	async retryInvitationDelivery(profileId: string, invitationId: string): Promise<void> {
		await this.cloud.rpc("qorpera_retry_profile_invitation_delivery", {
			p_profile_id: requiredUuid(profileId, "Profile id"),
			p_invitation_id: requiredUuid(invitationId, "Invitation id"),
		});
	}

	async updateMemberRole(profileId: string, memberUserId: string, memberRole: HostedProfileRole): Promise<void> {
		await this.cloud.rpc("qorpera_update_profile_member_role", {
			p_profile_id: requiredUuid(profileId, "Profile id"),
			p_member_user_id: requiredUuid(memberUserId, "Member id"),
			p_role: memberRole,
		});
	}

	async removeMember(profileId: string, memberUserId: string): Promise<void> {
		await this.cloud.rpc("qorpera_remove_profile_member", {
			p_profile_id: requiredUuid(profileId, "Profile id"),
			p_member_user_id: requiredUuid(memberUserId, "Member id"),
		});
	}

	async leaveProfile(profileId: string): Promise<void> {
		await this.cloud.rpc("qorpera_leave_hosted_profile", { p_profile_id: requiredUuid(profileId, "Profile id") });
	}

	async deleteProfile(profileId: string): Promise<void> {
		await this.cloud.rpc("qorpera_delete_hosted_profile", { p_profile_id: requiredUuid(profileId, "Profile id") });
	}

	listStaff(profileId: string, signal?: AbortSignal): Promise<HostedStaffAgent[]> {
		return this.#rpc(
			"qorpera_list_profile_staff",
			{ p_profile_id: requiredUuid(profileId, "Profile id") },
			signal,
		).then(parseStaffList);
	}

	getOrganization(profileId: string, signal?: AbortSignal): Promise<HostedCompanyOrganization | undefined> {
		return this.#rpc(
			"qorpera_company_organization_json",
			{ p_profile_id: requiredUuid(profileId, "Profile id") },
			signal,
		).then(parseHostedCompanyOrganization);
	}

	listRoomDrafts(roomId: string): Promise<RoomDraft[]> {
		return listRoomDrafts(this.cloud, requiredUuid(roomId, "Room id").toLowerCase());
	}

	putRoomDraft(
		roomId: string,
		ownerUserId: string,
		baseRevision: number,
		body: string,
		quotes: readonly MessageQuote[],
	): Promise<RoomDraftWrite> {
		if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) throw new Error("Draft revision is invalid");
		return putRoomDraft(
			this.cloud,
			requiredUuid(roomId, "Room id").toLowerCase(),
			requiredUuid(ownerUserId, "Draft owner").toLowerCase(),
			baseRevision,
			body,
			quotes,
		);
	}

	subscribeRoomDrafts(
		roomId: string,
		onDraft: (draft: RoomDraft) => void,
		onHealth: (phase: RealtimePhase) => void,
	): RoomDraftSubscription {
		return subscribeRoomDrafts(this.cloud, requiredUuid(roomId, "Room id").toLowerCase(), onDraft, onHealth);
	}

	joinPresence(
		profileId: string,
		onMembers: (members: PresenceMember[]) => void,
		onHealth: (health: PresenceHealth) => void,
	): CloudPresenceHandle {
		return joinCompanyPresence(this.cloud, requiredUuid(profileId, "Profile id"), onMembers, onHealth);
	}

	joinFoundingPresence(profileId: string, listener: FoundingPresenceListener): FoundingPresenceHandle {
		return joinFoundingPresence(this.cloud, requiredUuid(profileId, "Profile id").toLowerCase(), listener);
	}

	listMemberMentions(profileId: string, signal?: AbortSignal): Promise<MemberMentions[]> {
		return listMemberMentions(this.cloud, requiredUuid(profileId, "Profile id"), signal);
	}

	markMentionsSeen(sessionId: string): Promise<void> {
		return markMentionsSeen(this.cloud, requiredUuid(sessionId, "Session id"));
	}

	listWaitingApprovals(profileId: string, signal?: AbortSignal): Promise<WaitingApproval[]> {
		return listWaitingApprovals(this.cloud, requiredUuid(profileId, "Profile id"), signal);
	}

	listWaitingWork(profileId: string, signal?: AbortSignal): Promise<WaitingWork[]> {
		return listWaitingWork(this.cloud, requiredUuid(profileId, "Profile id"), signal);
	}

	listScreensInUse(profileId: string, signal?: AbortSignal): Promise<ScreensInUse> {
		return listScreensInUse(this.cloud, requiredUuid(profileId, "Profile id"), signal);
	}

	listOpenQuestions(profileId: string): Promise<OpenQuestion[]> {
		return listOpenQuestions(this.cloud, requiredUuid(profileId, "Profile id"));
	}

	listOpenDecisions(profileId: string): Promise<OpenDecision[]> {
		return listOpenDecisions(this.cloud, requiredUuid(profileId, "Profile id"));
	}

	listCompanyOpenDecisions(profileId: string): Promise<OpenDecision[]> {
		return listCompanyOpenDecisions(this.cloud, requiredUuid(profileId, "Profile id"));
	}

	castDecisionVote(
		profileId: string,
		itemId: string,
		choice: string | undefined,
		note: string | undefined,
	): Promise<void> {
		return castDecisionVote(
			this.cloud,
			requiredUuid(profileId, "Profile id"),
			requiredUuid(itemId, "Decision id"),
			choice,
			note,
		);
	}

	readMemberAppLayout(profileId: string, signal?: AbortSignal): Promise<MemberAppLayoutRead> {
		return this.#rpc(
			"qorpera_member_app_layout",
			{ p_profile_id: requiredUuid(profileId, "Profile id") },
			signal,
		).then(parseMemberAppLayoutRead);
	}

	setMemberAppLayout(
		profileId: string,
		layout: MemberAppLayout,
		expected: string | null,
	): Promise<MemberAppLayoutRead> {
		return this.cloud
			.rpc("qorpera_set_member_app_layout", {
				p_profile_id: requiredUuid(profileId, "Profile id"),
				p_layout: layout,
				p_expected: expected,
			})
			.then(parseMemberAppLayoutRead);
	}

	readMemberSurfaceRail(profileId: string, signal?: AbortSignal): Promise<SurfaceRailLayoutRead> {
		return this.#rpc(
			"qorpera_member_surface_rail",
			{ p_profile_id: requiredUuid(profileId, "Profile id") },
			signal,
		).then(parseSurfaceRailLayoutRead);
	}

	setMemberSurfaceRail(
		profileId: string,
		layout: SurfaceRailLayout,
		expected: string | null,
	): Promise<SurfaceRailLayoutRead> {
		return this.cloud
			.rpc("qorpera_set_member_surface_rail", {
				p_profile_id: requiredUuid(profileId, "Profile id"),
				p_layout: layout,
				p_expected: expected,
			})
			.then(parseSurfaceRailLayoutRead);
	}

	readCompanySidebar(profileId: string, signal?: AbortSignal): Promise<CompanySidebar> {
		return this.#rpc(
			"qorpera_read_company_sidebar",
			{ p_profile_id: requiredUuid(profileId, "Profile id") },
			signal,
		).then(parseCompanySidebar);
	}

	manageCompanySidebar(profileId: string, request: SidebarRequest): Promise<CompanySidebar> {
		return this.cloud
			.rpc("qorpera_manage_company_sidebar", {
				p_profile_id: requiredUuid(profileId, "Profile id"),
				p_request: request,
			})
			.then(parseCompanySidebar);
	}

	listStaffActivity(environmentId: string, signal?: AbortSignal): Promise<HostedStaffExecutionActivity[]> {
		return this.#rpc(
			"qorpera_list_staff_execution_activity",
			{
				p_environment_id: requiredUuid(environmentId, "Environment id"),
			},
			signal,
		).then(parseStaffExecutionActivity);
	}

	getRunRecovery(runId: string, signal?: AbortSignal): Promise<HostedRunRecovery> {
		return this.#rpc("qorpera_get_execution_run_recovery", { p_run_id: requiredUuid(runId, "Run id") }, signal).then(
			parseRunRecovery,
		);
	}

	discardFailedRun(runId: string): Promise<void> {
		const id = requiredUuid(runId, "Run id");
		return this.cloud
			.rpc("qorpera_resolve_failed_execution_run", { p_run_id: id, p_action: "discard" })
			.then((value) => parseRunResolution(value, id, "discard"));
	}

	acknowledgeFailedRun(runId: string): Promise<void> {
		const id = requiredUuid(runId, "Run id");
		return this.cloud
			.rpc("qorpera_resolve_failed_execution_run", { p_run_id: id, p_action: "acknowledge" })
			.then((value) => parseRunResolution(value, id, "acknowledge"));
	}

	retryFailedRun(runId: string): Promise<void> {
		const id = requiredUuid(runId, "Run id");
		return this.cloud
			.rpc("qorpera_resolve_failed_execution_run", { p_run_id: id, p_action: "retry" })
			.then((value) => parseRunResolution(value, id, "retry"));
	}

	retryRoomDelivery(runId: string, sponsorBindingId: string, sponsorVersion: number): Promise<void> {
		const id = requiredUuid(runId, "Run id");
		if (!Number.isSafeInteger(sponsorVersion) || sponsorVersion < 1) throw new Error("Model account is invalid.");
		return this.cloud
			.rpc("qorpera_retry_room_delivery", {
				p_run_id: id,
				p_sponsor_binding_id: requiredUuid(sponsorBindingId, "Model account"),
				p_sponsor_version: sponsorVersion,
			})
			.then((value) => parseRoomDeliveryRetry(value, id));
	}

	movePausedRun(runId: string, connectionId: string): Promise<void> {
		const id = requiredUuid(runId, "Run id");
		const connection = requiredUuid(connectionId, "Model account");
		return this.cloud
			.rpc("qorpera_move_paused_run", { p_run_id: id, p_connection_id: connection })
			.then((value) => parsePausedRunMove(value, id, connection));
	}

	listSessions(environmentId: string, signal?: AbortSignal, since?: PageCursor): Promise<HostedSession[]> {
		return collectPages((cursor) => {
			signal?.throwIfAborted();
			const after = cursor ?? since;
			return this.#rpc(
				"qorpera_list_shared_sessions_page",
				{
					p_environment_id: requiredUuid(environmentId, "Environment id"),
					p_after_updated_at: after?.time ?? null,
					p_after_id: after?.id ?? null,
					p_limit: 100,
				},
				signal,
			).then(parseSessionPage);
		});
	}

	ensureStaffSession(
		environmentId: string,
		staffAgentId: string,
		clientSessionId: string,
		title: string,
	): Promise<StaffSessionHandle> {
		return this.cloud
			.rpc("qorpera_ensure_staff_session", {
				p_environment_id: requiredUuid(environmentId, "Environment id"),
				p_staff_agent_id: staffAgentId,
				p_client_session_id: requiredUuid(clientSessionId, "Client session id"),
				p_title: title.trim().slice(0, 256) || "Conversation",
			})
			.then(parseStaffSessionHandle);
	}

	agentThread(environmentId: string, staffAgentId: string): Promise<AgentThreadHandle> {
		return this.cloud
			.rpc("qorpera_agent_thread", {
				p_environment_id: requiredUuid(environmentId, "Environment id"),
				p_staff_agent_id: requiredUuid(staffAgentId, "Staff agent id"),
			})
			.then(parseAgentThreadHandle);
	}

	readSessionEvents(
		sessionId: string,
		afterSequence = 0,
		limit = 500,
		signal?: AbortSignal,
	): Promise<HostedSessionEvent[]> {
		return this.#rpc(
			"qorpera_read_session_events",
			{
				p_session_id: requiredUuid(sessionId, "Session id"),
				p_after_sequence: afterSequence,
				p_limit: limit,
			},
			signal,
		).then(parseEvents);
	}

	async readSessionMemoryGeneration(sessionId: string, signal?: AbortSignal): Promise<number | undefined> {
		const id = requiredUuid(sessionId, "Session id");
		const query = this.cloud.supabase.from("qorpera_shared_sessions").select("memory_generation").eq("id", id);
		const bound = signal && typeof query.abortSignal === "function" ? query.abortSignal(signal) : query;
		const { data, error } = await bound.maybeSingle();
		if (error) throw error;
		const generation = (data as { memory_generation?: unknown } | null)?.memory_generation;
		return typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 0
			? generation
			: undefined;
	}

	readSessionEventsTail(
		sessionId: string,
		beforeSequence: number | undefined,
		limit: number,
		signal?: AbortSignal,
	): Promise<HostedSessionEvent[]> {
		return this.#rpc(
			"qorpera_read_session_events_tail",
			{
				p_session_id: requiredUuid(sessionId, "Session id"),
				p_before_sequence: beforeSequence ?? null,
				p_limit: limit,
			},
			signal,
		).then(parseEvents);
	}

	listCodingSessions(sessionId: string, signal?: AbortSignal): Promise<CodingSession[]> {
		const asked = performance.now();
		return this.#rpc(
			"qorpera_list_coding_sessions",
			{ p_session_id: requiredUuid(sessionId, "Session id") },
			signal,
		).then((value) => parseCodingSessions(value, asked));
	}

	readCodingSession(workerId: string, afterEvent = 0, limit = 200, signal?: AbortSignal): Promise<CodingSessionRead> {
		const asked = performance.now();
		return this.cloud
			.rpc(
				"qorpera_read_coding_session",
				{
					p_worker_id: requiredUuid(workerId, "Coding session id"),
					p_after_event: afterEvent,
					p_limit: limit,
				},
				signal,
			)
			.then((value) => parseCodingSessionRead(value, asked));
	}

	answerCodingSession(workerId: string, text: string, clientRequestId: string): Promise<CodingSession> {
		const asked = performance.now();
		return this.cloud
			.rpc("qorpera_answer_coding_session", {
				p_worker_id: requiredUuid(workerId, "Coding session id"),
				p_text: text,
				p_client_request_id: requiredUuid(clientRequestId, "Client request id"),
			})
			.then((value) => parseCodingSession(value, asked));
	}

	delegateCodingSession(workerId: string, clientRequestId: string): Promise<CodingSession> {
		const asked = performance.now();
		return this.cloud
			.rpc("qorpera_delegate_coding_session", {
				p_worker_id: requiredUuid(workerId, "Coding session id"),
				p_client_request_id: requiredUuid(clientRequestId, "Client request id"),
			})
			.then((value) => parseCodingSession(value, asked));
	}

	archiveCodingSession(workerId: string, clientRequestId: string): Promise<CodingSession> {
		const asked = performance.now();
		return this.cloud
			.rpc("qorpera_archive_coding_session", {
				p_worker_id: requiredUuid(workerId, "Coding session id"),
				p_client_request_id: requiredUuid(clientRequestId, "Client request id"),
			})
			.then((value) => parseCodingSession(value, asked));
	}

	listCodingSessionLogins(workerId: string, signal?: AbortSignal): Promise<CodingSessionLogins> {
		return this.#rpc(
			"qorpera_list_coding_session_logins",
			{ p_worker_id: requiredUuid(workerId, "Coding session id") },
			signal,
		).then(parseCodingSessionLogins);
	}

	chooseCodingSessionLogin(workerId: string, connectionId: string): Promise<CodingSession> {
		const asked = performance.now();
		return this.cloud
			.rpc("qorpera_choose_coding_session_login", {
				p_worker_id: requiredUuid(workerId, "Coding session id"),
				p_connection_id: requiredUuid(connectionId, "Login id"),
			})
			.then((value) => parseCodingSession(value, asked));
	}

	listAgentProposals(environmentId: string, staffAgentId: string, signal?: AbortSignal): Promise<FolderProposalPage> {
		return this.#rpc(
			"qorpera_member_folder_agent_proposals",
			{
				p_environment_id: requiredUuid(environmentId, "Company id"),
				p_staff_agent_id: requiredUuid(staffAgentId, "Staff agent id"),
				p_request: {},
			},
			signal,
		).then(parseFolderProposalPage);
	}

	discardProposal(environmentId: string, proposalId: string): Promise<FolderProposalStatus> {
		const id = requiredUuid(proposalId, "Proposal id");
		return this.cloud
			.rpc("qorpera_member_folder_discard_proposal", {
				p_environment_id: requiredUuid(environmentId, "Company id"),
				p_proposal_id: id,
			})
			.then((value) => parseFolderProposalDiscard(value, id));
	}

	listSessionInputs(
		sessionId: string,
		afterPosition = 0,
		limit = 100,
		signal?: AbortSignal,
	): Promise<PendingSessionInputPage> {
		return this.#rpc(
			"qorpera_list_session_inputs",
			{
				p_session_id: requiredUuid(sessionId, "Session id"),
				p_after_position: afterPosition,
				p_limit: limit,
			},
			signal,
		).then(parsePendingSessionInputs);
	}

	listSecretConnections(
		profileId: string,
		environmentId: string,
		signal?: AbortSignal,
	): Promise<CloudSecretReference[]> {
		return this.#rpc(
			"qorpera_list_cloud_secret_connections",
			{
				p_profile_id: requiredUuid(profileId, "Profile id"),
				p_environment_id: requiredUuid(environmentId, "Environment id"),
			},
			signal,
		).then(parseSecretReferences);
	}

	beginSecretCapture(input: {
		profileId: string;
		environmentId: string;
		ownerKind: "company" | "member";
		ownerUserId?: string;
		connectorId: string;
		secretName: string;
		purpose: string;
		existingSecretId?: string;
	}): Promise<CloudSecretCaptureTicket> {
		return this.cloud
			.rpc("qorpera_begin_cloud_secret_capture", {
				p_profile_id: requiredUuid(input.profileId, "Profile id"),
				p_environment_id: requiredUuid(input.environmentId, "Environment id"),
				p_owner_kind: input.ownerKind,
				p_owner_user_id: input.ownerUserId ? requiredUuid(input.ownerUserId, "Owner") : null,
				p_connector_id: input.connectorId,
				p_secret_name: input.secretName,
				p_purpose: input.purpose,
				p_existing_secret_id: input.existingSecretId ? requiredUuid(input.existingSecretId, "Secret id") : null,
			})
			.then(parseSecretCaptureTicket);
	}

	async captureSecret(
		ticket: CloudSecretCaptureTicket,
		value: string,
		signal?: AbortSignal,
	): Promise<CloudSecretReference> {
		if (!value || value.length > 32 * 1024) throw new Error("The secret is empty or too long.");
		const route = `${ticket.serviceOrigin}/v1/captures/${ticket.ticketId}?company=${ticket.companyId}`;
		try {
			return await withAbortScopes(
				[signal],
				async (captureSignal) => {
					const response = await fetch(route, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							schema: "qorpera.cloud-secret-capture-request/v1",
							captureCapability: ticket.captureCapability,
							fields: { value },
						}),
						redirect: "error",
						credentials: "omit",
						signal: captureSignal,
					});
					if (!response.ok) throw new Error("The secret could not be saved. Try again in a moment.");
					return parseSecretReference(await response.json());
				},
				SECRET_CAPTURE_TIMEOUT_MS,
			);
		} catch (error) {
			if (
				!signal?.aborted &&
				typeof error === "object" &&
				error !== null &&
				"name" in error &&
				error.name === "TimeoutError"
			) {
				throw new Error("The secret could not be saved. Try again in a moment.");
			}
			throw error;
		}
	}

	answerInteraction(
		sessionId: string,
		clientInputId: string,
		interactionId: string,
		outcome: string,
		answer: Record<string, JsonValue> = {},
		sponsor?: { sponsorBindingId: string; sponsorVersion: number },
	): Promise<SessionInputReceipt> {
		return this.cloud
			.rpc("qorpera_answer_interaction", {
				p_session_id: requiredUuid(sessionId, "Session id"),
				p_client_input_id: requiredUuid(clientInputId, "Client input id"),
				p_interaction_id: requiredUuid(interactionId, "Interaction id"),
				p_outcome: outcome,
				p_answer: answer,
				...(sponsor
					? {
							p_sponsor_binding_id: requiredUuid(sponsor.sponsorBindingId, "Sponsor binding id"),
							p_sponsor_version: sponsor.sponsorVersion,
						}
					: {}),
			})
			.then(parseSessionInputReceipt);
	}

	answerActionReview(
		reviewId: string,
		clientInputId: string,
		answer: ActionReviewAnswer,
		ruleText: string | undefined,
		sponsor?: { sponsorBindingId: string; sponsorVersion: number },
	): Promise<ActionReviewReceipt> {
		return this.cloud
			.rpc("qorpera_answer_action_review", {
				p_review_id: requiredUuid(reviewId, "Approval id"),
				p_client_input_id: requiredUuid(clientInputId, "Client input id"),
				p_answer: answer,
				...(ruleText === undefined ? {} : { p_rule_text: ruleText }),
				...(sponsor
					? {
							p_sponsor_binding_id: requiredUuid(sponsor.sponsorBindingId, "Sponsor binding id"),
							p_sponsor_version: sponsor.sponsorVersion,
						}
					: {}),
			})
			.then(parseActionReviewReceipt);
	}

	getCompanyFile(environmentId: string, signal?: AbortSignal): Promise<HostedCompanyFile> {
		return this.#rpc(
			"qorpera_get_company_file",
			{ p_environment_id: requiredUuid(environmentId, "Environment id") },
			signal,
		).then(parseCompanyFile);
	}

	async submitFeedback(clientFeedbackId: string, category: string, details: string): Promise<void> {
		await this.cloud.rpc("qorpera_submit_product_feedback", {
			p_client_feedback_id: requiredUuid(clientFeedbackId, "Feedback id"),
			p_category: category,
			p_details: details,
			p_include_diagnostics: false,
			p_diagnostics: {},
		});
	}

	getMemberPhoneSettings(): Promise<MemberPhoneSettings> {
		return getMemberPhoneSettings(this.cloud);
	}

	setMemberPhoneNumber(phoneNumber: string | null): Promise<MemberPhoneSettings> {
		return setMemberPhoneNumber(this.cloud, phoneNumber);
	}

	acceptPhoneCallTerms(version?: string): Promise<MemberPhoneSettings> {
		return acceptPhoneCallTerms(this.cloud, version);
	}

	listSessionPhoneCalls(sessionId: string): Promise<PhoneCallRecord[]> {
		return listSessionPhoneCalls(this.cloud, requiredUuid(sessionId, "Session id"));
	}

	controlPhoneCall(
		callId: string,
		control: PhoneCallControlAction,
		transferPhoneNumber?: string,
	): Promise<PhoneCallControlResult> {
		return controlPhoneCall(this.cloud, requiredUuid(callId, "Call id"), control, transferPhoneNumber);
	}

	answerPhoneCallQuestion(
		questionId: string,
		action: "send" | "skip",
		answer?: string,
	): Promise<PhoneCallQuestionAnswerResult> {
		return answerPhoneCallQuestion(this.cloud, requiredUuid(questionId, "Question id"), action, answer);
	}

	resolvePhoneCallContext(
		requestId: string,
		decision: "approved" | "denied",
		context?: string,
	): Promise<PhoneCallContextResolutionResult> {
		return resolvePhoneCallContext(this.cloud, requiredUuid(requestId, "Request id"), decision, context);
	}

	downloadPhoneCallRecording(storagePath: string): Promise<Blob> {
		return downloadPhoneCallRecording(this.cloud, storagePath);
	}
}

export interface CloudSecretReference {
	secretId: string;
	version: number;
	connectorId: string;
	secretName: string;
	purpose: string;
	ownerKind: "company" | "member";
	ownerUserId?: string;
	status: "active" | "revoked";
}

export interface CloudSecretCaptureTicket {
	ticketId: string;
	captureCapability: string;
	serviceOrigin: string;
	companyId: string;
	secretId: string;
	version: number;
	expiresAt: string;
}

function parseSecretReference(value: unknown): CloudSecretReference {
	const input = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	if (
		typeof input.secretId !== "string" ||
		!Number.isSafeInteger(input.version) ||
		typeof input.connectorId !== "string" ||
		typeof input.secretName !== "string" ||
		(input.ownerKind !== "company" && input.ownerKind !== "member") ||
		(input.status !== "active" && input.status !== "revoked")
	)
		throw new Error("The saved secret's description is invalid.");
	return {
		secretId: requiredUuid(input.secretId, "Secret id"),
		version: input.version as number,
		connectorId: input.connectorId,
		secretName: input.secretName,
		purpose: typeof input.purpose === "string" ? input.purpose : "",
		ownerKind: input.ownerKind,
		...(typeof input.ownerUserId === "string" ? { ownerUserId: input.ownerUserId } : {}),
		status: input.status,
	};
}

function parseSecretReferences(value: unknown): CloudSecretReference[] {
	return Array.isArray(value) ? value.map(parseSecretReference) : [];
}

function parseSecretCaptureTicket(value: unknown): CloudSecretCaptureTicket {
	const input = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	const scope =
		input.scope && typeof input.scope === "object" && !Array.isArray(input.scope)
			? (input.scope as Record<string, unknown>)
			: {};
	let origin: string;
	try {
		const url = new URL(String(input.serviceOrigin));
		if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash) throw new Error("origin");
		origin = url.origin;
	} catch {
		throw new Error("The secret service is not set up for this company.");
	}
	if (
		input.schema !== "qorpera.cloud-secret-capture/v1" ||
		typeof input.ticketId !== "string" ||
		typeof input.captureCapability !== "string" ||
		typeof scope.companyId !== "string" ||
		typeof scope.secretId !== "string" ||
		!Number.isSafeInteger(scope.version) ||
		typeof input.expiresAt !== "string"
	)
		throw new Error("The secret ticket is invalid.");
	return {
		ticketId: requiredUuid(input.ticketId, "Ticket id"),
		captureCapability: input.captureCapability,
		serviceOrigin: origin,
		companyId: requiredUuid(scope.companyId, "Company id"),
		secretId: requiredUuid(scope.secretId, "Secret id"),
		version: scope.version as number,
		expiresAt: input.expiresAt,
	};
}

function parseEmails(value: unknown): string[] {
	if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
		throw new Error("The cloud answered something other than a list of emails.");
	return value;
}
