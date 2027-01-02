/* Danish interface text, keyed by the English source exactly as the code
 * passes it to t() / uiText(). One file per area of the app; a key lives in
 * one file only (test/translations.test.ts checks). Wording follows
 * qorpera.com. */
export const SETTINGS: Record<string, string> = {
	// Settings dialog (app/views/settings.ts)
	"Search settings": "Søg i indstillinger",
	"No settings found.": "Ingen indstillinger fundet.",
	"Settings sections": "Indstillingssektioner",
	"Close settings": "Luk indstillinger",
	"Open a company to see these settings.": "Åbn en virksomhed for at se disse indstillinger.",

	// Profile picture (app/views/account-picture.ts, ui/picture-file.ts)
	"Profile picture": "Profilbillede",
	"Add a profile picture": "Tilføj et profilbillede",
	"Change profile picture": "Skift profilbillede",
	"Saving your profile picture": "Gemmer dit profilbillede",
	"Opening your picture": "Åbner dit billede",
	"Choose a new picture": "Vælg et nyt billede",
	"Remove picture": "Fjern billede",
	"Fit your picture": "Tilpas dit billede",
	"Drag the picture to move it; zoom to fit.": "Træk i billedet for at flytte det; zoom for at tilpasse.",
	"Picture position": "Billedets placering",
	Zoom: "Zoom",
	Save: "Gem",
	"Your picture could not be changed.": "Dit billede kunne ikke ændres.",
	"Your picture could not be saved. Try again in a moment.": "Dit billede kunne ikke gemmes. Prøv igen om lidt.",
	"Choose a picture file, such as a JPEG, PNG or WebP.": "Vælg en billedfil, for eksempel JPEG, PNG eller WebP.",
	"Choose a picture smaller than 25 MB.": "Vælg et billede, der er mindre end 25 MB.",
	"This browser could not read that picture. Try a JPEG or PNG.":
		"Browseren kunne ikke læse billedet. Prøv en JPEG eller PNG.",
	"This browser cannot prepare pictures.": "Browseren kan ikke klargøre billeder.",
	"That picture is too detailed to upload.": "Billedet er for detaljeret til at blive uploadet.",

	// General (app/views/account.ts, appearance.ts, ui/preference-picker.ts)
	"write your name": "skriv dit navn",
	Username: "Brugernavn",
	"Enter a name between 1 and 64 characters.": "Skriv et navn på mellem 1 og 64 tegn.",
	"Sign in to change your name.": "Log ind for at ændre dit navn.",
	"Your name could not be saved. Try again.": "Dit navn kunne ikke gemmes. Prøv igen.",
	"Your browser could not save the language preference.": "Din browser kunne ikke gemme dit valg af sprog.",
	"Your browser could not save the time zone preference.": "Din browser kunne ikke gemme dit valg af tidszone.",
	"Your browser could not save the theme preference.": "Din browser kunne ikke gemme dit valg af tema.",
	"Your browser could not save the composer color preference.":
		"Din browser kunne ikke gemme dit valg af farve til skrivefeltet.",
	System: "System",
	"Interface size": "Grænsefladens størrelse",
	Big: "Stor",
	Small: "Lille",
	"Your browser could not save the interface size preference.": "Din browser kunne ikke gemme dit valg af størrelse.",
	"Composer color": "Skrivefeltets farve",
	Blue: "Blå",
	Green: "Grøn",
	Grey: "Grå",
	"Language & region": "Sprog og område",
	"Search language": "Søg efter sprog",
	"Time zone": "Tidszone",
	"Message times and new routines use this zone.": "Tidspunkter på beskeder og nye rutiner følger denne zone.",
	"Search time zone": "Søg efter tidszone",
	"No matches": "Ingen resultater",
	"Clear search": "Ryd søgning",

	// Good will (app/views/settings-good-will.ts). The name is one key: change "Goodwill" here to rename it.
	"Good will": "Goodwill",
	"We lend you our machines for free as an investment in your company. In exchange, {company} pays a good will tax to Qorpera. The more you earn, the smaller the tax rate.":
		"Vi låner jer vores maskiner gratis som en investering i jeres virksomhed. Til gengæld betaler {company} en goodwill-skat til Qorpera. Jo mere I tjener, jo lavere er satsen.",
	"Loading {name}…": "Henter {name}…",
	"{name} could not be read just now.": "{name} kunne ikke læses lige nu.",
	Invoices: "Fakturaer",
	"No invoices yet": "Ingen fakturaer endnu",
	"{amount} so far this month": "{amount} indtil videre denne måned",
	"{amount} so far. Final on the 5th": "{amount} indtil videre. Endelig den 5.",
	"{amount} to be charged": "{amount} bliver trukket",
	"{amount}, waiting for a card": "{amount}, venter på et kort",
	"{amount} moves to next month": "{amount} flyttes til næste måned",
	"{amount} moves to next month (under {least})": "{amount} flyttes til næste måned (under {least})",
	"Nothing to pay": "Intet at betale",
	"Not charged: payments were not open yet": "Ikke trukket: betaling var ikke åbnet endnu",
	"{amount}: the card was declined. Stripe tries again.": "{amount}: kortet blev afvist. Stripe prøver igen.",
	"{amount} charged {date}": "{amount} trukket {date}",
	"{amount} charged": "{amount} trukket",
	Card: "Kort",
	"{brand} ending {last4}": "{brand} der ender på {last4}",
	"Paid with": "Betales med",
	"Your {card}": "Dit {card}",
	"{name}'s card": "{name}s kort",
	"A founder's card": "En stifters kort",
	"No card needed until there are sales": "Intet kort nødvendigt, før der er salg",
	"Add card": "Tilføj kort",
	"Change card": "Skift kort",
	"Opening…": "Åbner…",
	"Only the company's founders add its card.": "Kun virksomhedens stiftere tilføjer dens kort.",
	"Cards can't be added yet. Nothing is charged until then.":
		"Kort kan ikke tilføjes endnu. Intet bliver trukket indtil da.",
	"Payments are unavailable right now. Try again in a moment.":
		"Betaling er ikke tilgængelig lige nu. Prøv igen om lidt.",
	"{rate} of each month's first {amount} from customers, then less. Moms is added on the invoice.":
		"{rate} af hver måneds første {amount} fra kunder, derefter mindre. Moms lægges på fakturaen.",
	"Under {least} moves to the next month.": "Under {least} flyttes til næste måned.",
	"Open the invoice for {month}": "Åbn fakturaen for {month}",
	"{name} in your companies": "{name} i dine virksomheder",
	"Each company pays from its own card. Where you only help out, you never pay.":
		"Hver virksomhed betaler med sit eget kort. Hvor du kun hjælper til, betaler du aldrig.",
	"paid on your card in {year}": "betalt med dit kort i {year}",
	"{amount} from customers": "{amount} fra kunder",
	"No sales yet": "Intet salg endnu",
	"Paid by another founder": "Betales af en anden stifter",
	"No card yet": "Intet kort endnu",
	"Card saved. It pays the company's next invoice.": "Kortet er gemt. Det betaler virksomhedens næste faktura.",
	"Your card could not pay {month}'s {name} of {amount}. Stripe tries again, or open the invoice to pay it another way.":
		"Dit kort kunne ikke betale {name} for {month} på {amount}. Stripe prøver igen, eller åbn fakturaen og betal på en anden måde.",
	"The company's card could not pay {month}'s {name} of {amount}. Stripe tries again, or open the invoice to pay it another way.":
		"Virksomhedens kort kunne ikke betale {name} for {month} på {amount}. Stripe prøver igen, eller åbn fakturaen og betal på en anden måde.",
	"Open the invoice": "Åbn fakturaen",
	// Shared with other settings pages (agent-routines.ts, settings-hooks.ts, team.ts, settings-connections.ts).
	Paused: "Sat på pause",
	Team: "Team",
	"Busy right now. Try again in a moment.": "Der er travlt lige nu. Prøv igen om lidt.",

	// Friends (app/views/friends.ts)
	"Request sent to {email}.": "Anmodning sendt til {email}.",
	Decline: "Afvis",
	"Search friends, or type an email to add someone": "Søg efter venner, eller skriv en e-mail for at tilføje nogen",
	"Company invitations": "Invitationer til virksomheder",
	"{name} invited you as a spectator · no subscription needed":
		"{name} har inviteret dig som tilskuer · intet abonnement",
	"Invited as a spectator · no subscription needed": "Inviteret som tilskuer · intet abonnement",
	"Requests for you": "Anmodninger til dig",
	"asked {date}": "modtaget {date}",
	Sent: "Sendt",
	"sent {date}": "sendt {date}",
	"Friends ({count})": "Venner ({count})",
	"since {date}": "siden {date}",
	"Loading friends": "Henter venner",
	"Nobody here by that address. Send {email} a friend request.":
		"Ingen her med den adresse. Send {email} en venneanmodning.",
	"Nobody here by that name.": "Ingen her med det navn.",
	"No Qorpera account uses {email}.": "Ingen Qorpera-konto bruger {email}.",
	"That is your own address.": "Det er din egen adresse.",
	"Looking up {email}": "Slår {email} op",
	"No friends yet. Add someone by their Qorpera email address.":
		"Ingen venner endnu. Tilføj nogen med deres Qorpera-e-mailadresse.",
	"Invite friends into your companies. Invitations to join other companies show up here too.":
		"Inviter venner ind i dine virksomheder. Invitationer til andre virksomheder vises også her.",
	"Send request": "Send anmodning",

	// Company: members, roles, invitations (app/views/team.ts)
	"Loading team": "Henter team",
	"Company members": "Virksomhedens medlemmer",
	"Role for {name}": "Rolle for {name}",
	"{name} is now {role}.": "{name} er nu {role}.",
	Founder: "Stifter",
	"Step down": "Træd tilbage",
	"Step down as founder of {company}? You stay as an admin.":
		"Træd tilbage som stifter af {company}? Du bliver administrator.",
	"You stepped down as founder.": "Du er trådt tilbage som stifter.",
	"Make founder": "Gør til stifter",
	"Make {name} a founder? Founders can only step down or leave on their own.":
		"Gør {name} til stifter? En stifter kan kun selv træde tilbage eller forlade virksomheden.",
	"Make someone else a founder before you leave.": "Gør en anden til stifter, før du forlader virksomheden.",
	"Company setup must finish before you can leave.": "Virksomheden skal være sat op, før du kan forlade den.",
	Building: "Bygger",
	Spectator: "Tilskuer",
	"Remove {name} from {company}?": "Fjern {name} fra {company}?",
	"{name} was removed.": "{name} blev fjernet.",
	"Invited · email failed": "Inviteret · e-mail mislykkedes",
	Invited: "Inviteret",
	"Retry email": "Send e-mail igen",
	"Delivery retry queued.": "E-mailen er sat i kø igen.",
	"Invitation cancelled.": "Invitationen er annulleret.",
	"Invite a friend": "Inviter en ven",
	"Pick from your friends or add someone first": "Vælg blandt dine venner, eller tilføj nogen først",
	"Friend’s email": "Din vens e-mail",
	"Search friends": "Søg efter venner",
	"Search friends to invite": "Søg efter venner at invitere",
	"Friends to invite": "Venner at invitere",
	"No matching friends.": "Ingen venner fundet.",
	"Your friends could not be loaded. Enter an existing friend’s email below.":
		"Dine venner kunne ikke hentes. Skriv en eksisterende vens e-mail herunder.",
	"Invitation role": "Rolle for invitationen",
	Invite: "Inviter",
	"Invitation created.": "Invitationen er oprettet.",
	"Add a friend": "Tilføj en ven",
	"Delete company": "Slet virksomhed",
	"Leave company": "Forlad virksomhed",
	"Delete {company}? Type the company name to confirm.": "Slet {company}? Skriv virksomhedens navn for at bekræfte.",
	"Leave {company}? You lose access until someone invites you again.":
		"Forlad {company}? Du mister adgangen, indtil nogen inviterer dig igen.",
	Leave: "Forlad",

	// Company execution (app/views/company-execution.ts)

	// AI subscriptions (app/views/settings.ts)
	"AI subscriptions": "AI-abonnementer",
	"Company connections": "Virksomhedens forbindelser",
	"Your own AI subscriptions. They pay for the work you start, including your routines, and they leave with you.":
		"Dine egne AI-abonnementer. De betaler for det arbejde, du starter, også for dine rutiner, og de følger med dig, når du går.",
	"The company's own accounts. Every agent can use them, and they stay when someone leaves.":
		"Virksomhedens egne konti. Alle agenter kan bruge dem, og de bliver, når nogen går.",

	// AI subscriptions: model accounts (app/views/settings-connections.ts)
	"Continue with ChatGPT": "Fortsæt med ChatGPT",
	"Opening ChatGPT…": "Åbner ChatGPT…",
	"Finishing your ChatGPT sign-in…": "Afslutter dit ChatGPT-login…",
	"Your ChatGPT plan is connected.": "Dit ChatGPT-abonnement er forbundet.",
	"Disconnect your other ChatGPT plan first.": "Afbryd først forbindelsen til dit andet ChatGPT-abonnement.",
	"Signing in with ChatGPT is not available right now.": "Login med ChatGPT er ikke tilgængeligt lige nu.",
	"The ChatGPT sign-in was cancelled.": "ChatGPT-login blev annulleret.",
	"The ChatGPT sign-in took too long. Start it again.": "ChatGPT-login tog for lang tid. Start det igen.",
	"Too many sign-ins are under way. Try again in a few minutes.":
		"Der er for mange login i gang. Prøv igen om et par minutter.",
	"The ChatGPT sign-in did not finish. Try again.": "ChatGPT-login blev ikke gjort færdigt. Prøv igen.",
	"The ChatGPT sign-in could not be started. Try again.": "ChatGPT-login kunne ikke startes. Prøv igen.",
	"ChatGPT plan": "ChatGPT-abonnement",
	"Work while you're away": "Arbejd, mens du er væk",
	"Your agents may use this plan for routines while you're away. Routines that start on a webhook or a file change never use it.":
		"Dine agenter må bruge abonnementet til rutiner, mens du er væk. Rutiner, der starter på en webhook eller en filændring, bruger det aldrig.",
	"“Work while you're away” could not be changed. Try again.":
		"“Arbejd, mens du er væk” kunne ikke ændres. Prøv igen.",
	"{minutes}m": "{minutes} min",
	"{hours}h {minutes}m": "{hours} t {minutes} min",
	"{days}d {hours}h": "{days} d {hours} t",
	"Model accounts": "Modelkonti",
	"Refreshing…": "Opdaterer…",
	Updated: "Opdateret",
	"Usage could not be refreshed. Try again.": "Forbruget kunne ikke opdateres. Prøv igen.",
	"Your model accounts could not be read.": "Dine modelkonti kunne ikke hentes.",
	"Checking…": "Tjekker…",
	"No model accounts connected.": "Ingen modelkonti er forbundet.",
	"Add account": "Tilføj konto",
	"Adding accounts is not available yet.": "Du kan ikke tilføje konti endnu.",
	"Choose a model provider": "Vælg en modeludbyder",
	"Signing out…": "Logger ud…",
	"Email unavailable": "E-mail ikke tilgængelig",
	"Connection {id}": "Forbindelse {id}",
	"Added {time} · {id}": "Tilføjet {time} · {id}",
	"Sign out and add this account again to reconnect.": "Log ud og tilføj kontoen igen for at genoprette forbindelsen.",
	"ChatGPT no longer accepts this sign-in.": "ChatGPT godtager ikke længere dette login.",
	"The account could not be disconnected. Try again.": "Kontoen kunne ikke afbrydes. Prøv igen.",
	"Used in all your companies": "Bruges i alle dine virksomheder",
	"Stop using here": "Stop med at bruge her",
	"Stopping…": "Stopper…",
	"Sign out everywhere": "Log ud overalt",
	"Signing out everywhere…": "Logger ud overalt…",
	"You could not be signed out everywhere. Try again.": "Du kunne ikke logges ud overalt. Prøv igen.",
	"A ChatGPT subscription you add here is used in all your companies.":
		"Et ChatGPT-abonnement, du tilføjer her, bruges i alle dine virksomheder.",
	"Add ChatGPT subscription": "Tilføj ChatGPT-abonnement",
	"This subscription was added to {company} only. Open that company to see it.":
		"Abonnementet blev kun tilføjet til {company}. Åbn virksomheden for at se det.",
	// AI subscriptions with no company open (app/views/settings-ai-subscriptions.ts)
	"Create or join a company first. Then you can add a ChatGPT subscription here.":
		"Opret eller bliv medlem af en virksomhed først. Så kan du tilføje et ChatGPT-abonnement her.",
	"Your AI subscriptions could not be read.": "Dine AI-abonnementer kunne ikke hentes.",
	"Your companies can't share an AI subscription yet. Open a company to add one there.":
		"Dine virksomheder kan ikke dele et AI-abonnement endnu. Åbn en virksomhed for at tilføje et der.",
	"Usage limit reached · resets in {time}": "Forbrugsgrænsen er nået · nulstilles om {time}",
	"Usage unavailable": "Forbrug ikke tilgængeligt",
	"{percent}% left": "{percent}% tilbage",
	"{percent}% left at last check": "{percent}% tilbage ved sidste tjek",
	"{percent}% left at last check · {time}": "{percent}% tilbage ved sidste tjek · {time}",
	"ChatGPT did not answer for this account just now. If this stays, sign out and add this account again.":
		"ChatGPT svarede ikke for denne konto lige nu. Bliver det ved, så log ud og tilføj kontoen igen.",
	"Last checked {time}": "Sidst tjekket {time}",
	"Resets in {time}": "Nulstilles om {time}",
	"Reset passed · awaiting updated usage": "Nulstillet · venter på opdateret forbrug",
	"Reset time unavailable": "Tidspunkt for nulstilling ikke tilgængeligt",
	"Usage updates the next time Claude works on a task.":
		"Forbruget opdateres, næste gang Claude arbejder på en opgave.",
	"Usage updates once this login is in use and Claude works on a task.":
		"Forbruget opdateres, når dette login er i brug, og Claude arbejder på en opgave.",
	"{label} remaining usage": "{label}: resterende forbrug",
	"Preparing sign-in. The first time can take a minute or two.":
		"Gør login klar. Første gang kan tage et minut eller to.",
	"Waiting for you to finish signing in…": "Venter på, at du afslutter login…",
	"Sign-in has not finished.": "Login er ikke afsluttet.",
	"Sign-in could not be started. If you started one a moment ago, give it a few minutes to clear.":
		"Login kunne ikke startes. Har du lige startet et, så giv det et par minutter.",
	"Your code:": "Din kode:",
	"Open {provider} sign-in": "Åbn login hos {provider}",
	"This page updates by itself when you are done.": "Siden opdaterer sig selv, når du er færdig.",
	"Open Claude sign-in": "Åbn login hos Claude",
	"Sign in on Claude's page, then paste the code it shows you here.":
		"Log ind på Claudes side, og sæt så den kode, du får vist, ind her.",
	"Paste the code from Claude": "Sæt koden fra Claude ind",
	"Paste the code from Claude first.": "Sæt koden fra Claude ind først.",
	"Connecting Claude…": "Forbinder Claude…",
	"Claude chats, Claude Code work and the routines you put on it.":
		"Claude-chats, Claude Code-arbejde og de rutiner, du lægger på det.",
	"Claude chats, Claude Code work and the routines you put on it, in all your companies.":
		"Claude-chats, Claude Code-arbejde og de rutiner, du lægger på det, i alle dine virksomheder.",
	"Claude is connected. New Claude work in all your companies uses it.":
		"Claude er forbundet. Nyt Claude-arbejde i alle dine virksomheder bruger det.",
	"Claude login added. {email} stays in use until you pick another.":
		"Claude-login tilføjet. {email} forbliver i brug, til du vælger et andet.",
	"Sign in on Claude's page with the other account, then paste the code here. {email} stays in use until you pick the new one.":
		"Log ind på Claudes side med den anden konto, og sæt så koden ind her. {email} forbliver i brug, til du vælger det nye.",
	"Another Claude login": "Endnu et Claude-login",
	"Your Claude login": "Dit Claude-login",
	"Your other Claude login": "Dit andet Claude-login",
	"your other Claude login": "dit andet Claude-login",
	"That code did not work. Start the sign-in again.": "Koden virkede ikke. Start login forfra.",
	"The Claude sign-in could not be finished. Try again.": "Login hos Claude kunne ikke afsluttes. Prøv igen.",
	Claude: "Claude",
	"In use": "I brug",
	"Use this": "Brug denne",
	"Switching…": "Skifter…",
	"Not in use. New Claude work goes to the login marked In use.":
		"Ikke i brug. Nyt Claude-arbejde går til det login, der er markeret I brug.",
	"Sign out of this Claude login?": "Log ud af dette Claude-login?",
	"Chats, routines and waiting work on this login stop. Routines stay paused until you turn them on again. Claude Code work already running may finish first.":
		"Samtaler, rutiner og ventende arbejde på dette login stopper. Rutinerne er på pause, til du slår dem til igen. Claude Code-arbejde, der allerede kører, kan nå at blive færdigt.",
	"New Claude work moves to {email}. Chats, routines and waiting work on this login stop. Routines stay paused until you turn them on again. Claude Code work already running may finish first.":
		"Nyt Claude-arbejde flytter til {email}. Samtaler, rutiner og ventende arbejde på dette login stopper. Rutinerne er på pause, til du slår dem til igen. Claude Code-arbejde, der allerede kører, kan nå at blive færdigt.",
	"Pick the login new Claude work uses. Chats, routines and waiting work on this login stop. Routines stay paused until you turn them on again. Claude Code work already running may finish first.":
		"Vælg det login, nyt Claude-arbejde skal bruge. Samtaler, rutiner og ventende arbejde på dette login stopper. Rutinerne er på pause, til du slår dem til igen. Claude Code-arbejde, der allerede kører, kan nå at blive færdigt.",
	"Claude no longer accepts this sign-in.": "Claude godtager ikke længere dette login.",
	"Sign in for a year": "Log ind for et år",
	"New Claude sign-in": "Nyt login hos Claude",
	"Signed in {date}": "Logget ind {date}",
	"Works until {date}.": "Virker til {date}.",
	"This looks like another Claude account than before.": "Det her ligner en anden Claude-konto end før.",
	"Claude is connected until {date}. Nobody has to sign in again before then.":
		"Claude er forbundet til {date}. Ingen skal logge ind igen før da.",
	"Signed out, and Qorpera's copy is erased. To end it at Claude too, remove it at claude.ai/settings/claude-code.":
		"Du er logget ud, og Qorperas kopi er slettet. Vil du også afslutte det hos Claude, så fjern det på claude.ai/settings/claude-code.",
	"Sign in on Claude's page as {email}, then paste the code here. It lasts a year, and your chats, routines and companies stay on it.":
		"Log ind på Claudes side som {email}, og indsæt koden her. Det holder i et år, og dine samtaler, rutiner og virksomheder bliver på det.",
	"Sign in on Claude's page with the same account, then paste the code here. It lasts a year, and your chats, routines and companies stay on it.":
		"Log ind på Claudes side med den samme konto, og indsæt koden her. Det holder i et år, og dine samtaler, rutiner og virksomheder bliver på det.",
	"Sign in on Claude's page with an account that is not here yet, then paste the code here. It lasts a year.":
		"Log ind på Claudes side med en konto, der ikke er her endnu, og indsæt koden her. Det holder i et år.",
	"Sign in on Claude's page, then paste the code here. It lasts a year.":
		"Log ind på Claudes side, og indsæt koden her. Det holder i et år.",
	"Your Claude login {account} works until {date}. Sign in again in Settings before then, and your chats and routines go on.":
		"Dit Claude-login {account} virker til {date}. Log ind igen i Indstillinger før da, så fortsætter dine samtaler og rutiner.",
	"One of your Claude logins works until {date}. Sign in again in Settings before then, and your chats and routines go on.":
		"Et af dine Claude-logins virker til {date}. Log ind igen i Indstillinger før da, så fortsætter dine samtaler og rutiner.",
	"Use {email}": "Brug {email}",
	"The Claude login could not be switched. Try again.": "Claude-login kunne ikke skiftes. Prøv igen.",
	"1 reset": "1 nulstilling",
	"{count} resets": "{count} nulstillinger",
	"1 five-hour reset": "1 nulstilling af 5 timer",
	"{count} five-hour resets": "{count} nulstillinger af 5 timer",
	"1 weekly reset": "1 ugentlig nulstilling",
	"{count} weekly resets": "{count} ugentlige nulstillinger",
	"1 Fable reset": "1 Fable-nulstilling",
	"{count} Fable resets": "{count} Fable-nulstillinger",
	"1 full reset": "1 fuld nulstilling",
	"{count} full resets": "{count} fulde nulstillinger",
	"Using a reset…": "Bruger en nulstilling…",
	"Reset used · no resets left": "Nulstilling brugt · ingen nulstillinger tilbage",
	"Reset used": "Nulstilling brugt",
	"Reset used · {resets} left": "Nulstilling brugt · {resets} tilbage",
	"Couldn't reset your limits": "Dine grænser kunne ikke nulstilles",
	"Nothing was used · {resets} · try again in a moment": "Intet blev brugt · {resets} · prøv igen om lidt",
	"Couldn't confirm the reset went through": "Det kunne ikke bekræftes, at nulstillingen gik igennem",
	"Check the bars above in a moment before you use another reset.":
		"Se på bjælkerne ovenfor om lidt, før du bruger en ny nulstilling.",
	"use by {date}": "brug senest {date}",
	"Usable once you reach a limit": "Kan bruges, når du når en grænse",
	"refills your {limits}": "fylder din {limits} op",
	"Refills your {limits}": "Fylder din {limits} op",
	"your weekly reset day stays {day}": "din ugentlige nulstillingsdag er stadig {day}",
	"Use a reset": "Brug en nulstilling",
	"Keep going now with a reset": "Fortsæt nu med en nulstilling",
	"Default models": "Standardmodeller",
	"Your default models could not be read.": "Dine standardmodeller kunne ikke hentes.",
	"Default models saved.": "Standardmodeller er gemt.",
	"Default models changed elsewhere. Refreshed to latest.":
		"Standardmodeller blev ændret et andet sted. Opdateret til seneste.",
	"Connect that subscription below before choosing it as a default.":
		"Forbind abonnementet nedenfor, før du vælger det som standard.",
	"Default models could not be saved. Try again.": "Standardmodeller kunne ikke gemmes. Prøv igen.",
	Conversational: "Samtale",
	"Conversational model": "Samtalemodel",
	"Conversational effort": "Indsats til samtale",
	"Default for chats and rooms without a chosen model. It also sets your scheduled agents, which run at Medium until you choose an effort.":
		"Standard til chats og rum uden en valgt model. Den gælder også dine planlagte agenter, som kører på Mellem, indtil du vælger en indsats.",
	"Coding & working": "Kodning og arbejde",
	"Coding and working model": "Model til kodning og arbejde",
	"Coding and working effort": "Indsats til kodning og arbejde",
	"Default for background workers, coding sessions, Studio, and Ops. With a Claude model, the Interface sessions you start run on your Claude login. Each routine shows the login it runs on.":
		"Standard for baggrundsarbejdere, kodningssessioner, Studio og Ops. Med en Claude-model kører de Interface-sessioner, du starter, på dit Claude-login. Hver rutine viser, hvilket login den kører på.",
	"Default for background workers, coding sessions, Studio, and Ops. Routines keep using your ChatGPT login.":
		"Standard til baggrundsmedarbejdere, kodesessioner, Studio og Ops. Rutiner bruger fortsat dit ChatGPT-login.",
	"Voice model": "Stemmemodel",
	"Voice profile": "Stemmeprofil",
	"Default model and voice profile for narrated Studio breakdowns.":
		"Standardmodel og stemmeprofil til indtalte Studio-gennemgange.",
	"Image generation": "Billedgenerering",
	"Image generation model": "Model til billedgenerering",
	"Default model for generated images across chats, coding, workers, and Studio.":
		"Standardmodel til genererede billeder i chats, kodning, baggrundsarbejde og Studio.",
	Test: "Test",
	"Test {voice} voice": "Test stemmen {voice}",
	"Stop voice sample": "Stop stemmeprøve",
	"Voice sample could not be played. Try again.": "Stemmeprøven kunne ikke afspilles. Prøv igen.",
	Informative: "Informativ",
	Firm: "Bestemt",
	Upbeat: "Opløftende",
	Bright: "Lys",
	Breezy: "Let",
	Excitable: "Begejstret",
	Youthful: "Ungdommelig",
	"Easy-going": "Afslappet",
	Breathy: "Luftig",
	Clear: "Klar",
	Smooth: "Blød",
	Gravelly: "Hæs",
	Soft: "Blid",
	Even: "Jævn",
	Mature: "Moden",
	Direct: "Direkte",
	Friendly: "Venlig",
	Casual: "Uformel",
	Gentle: "Nænsom",
	Lively: "Livlig",
	Knowledgeable: "Vidende",
	Warm: "Varm",
	"Connect Claude or add a Gemini API key below to choose their models here.":
		"Forbind Claude eller tilføj en Gemini-API-nøgle nedenfor for at vælge deres modeller her.",
	"{model} (unavailable here)": "{model} (ikke tilgængelig her)",
	"{model} (no preview)": "{model} (ingen forhåndsvisning)",
	"API credits": "API-kredit",
	Unlimited: "Ubegrænset",
	"{balance} left of {limit}": "{balance} tilbage af {limit}",
	"{used} of {limit} used": "{used} af {limit} brugt",
	"{balance} available": "{balance} tilgængelig",
	"No credits available": "Ingen kredit tilgængelig",
	"Credits active": "Kredit aktiv",
	"Gemini API key": "Gemini-API-nøgle",
	"Gemini 4 Neon": "Gemini 4 Neon",
	"This key's Google project is on the Free Tier (quota limit 0). Gemini 4 Neon requires paid billing or claimed AI Ultra credits — claim your credits and link billing to this project in Google AI Studio, then click Check key.":
		"Denne nøgles Google-projekt er på gratispakken (kvotegrænse 0). Gemini 4 Neon kræver aktiv fakturering eller indløst AI Ultra-kredit — indløs din kredit, knyt fakturering til projektet i Google AI Studio, og klik på Tjek nøgle.",
	"Google returned a quota limit of 0 for Gemini 4 Neon on this key's project. Claim your AI Ultra credits or link a paid billing account to this project in Google AI Studio, then click Check key.":
		"Google returnerede kvotegrænse 0 for Gemini 4 Neon på denne nøgles projekt. Indløs din AI Ultra-kredit, eller knyt en faktureringskonto til projektet i Google AI Studio, og klik på Tjek nøgle.",
	"Google reported that billing or AI Ultra credits are not enabled for this key's project. Claim your monthly credits or enable billing in Google AI Studio, then click Check key.":
		"Google meldte, at fakturering eller AI Ultra-kredit ikke er slået til for denne nøgles projekt. Indløs din månedlige kredit, eller slå fakturering til i Google AI Studio, og klik på Tjek nøgle.",
	"Google reported that this key's billing account has no prepay credit balance. Even when AI Ultra credits are claimed, Google AI Studio requires a prepay credit balance above $0 to resume service (eligible credits apply first). Top up in Google AI Studio Billing, then click Check key.":
		"Google meldte, at denne nøgles faktureringskonto ikke har nogen forudbetalt kreditsaldo. Selv når AI Ultra-kredit er indløst, kræver Google AI Studio en forudbetalt kreditsaldo over $0 for at genoptage tjenesten (berettiget kredit bruges først). Tank op under Billing i Google AI Studio, og klik på Tjek nøgle.",
	"This key's Google AI Studio spending cap or credit balance was reached. Check your spend limit and credits in Google AI Studio.":
		"Denne nøgles forbrugsgrænse eller kreditsaldo i Google AI Studio er nået. Tjek din forbrugsgrænse og kredit i Google AI Studio.",
	"This key's Google project reached its daily Gemini API quota. Check your usage tier in Google AI Studio or wait for the daily reset.":
		"Denne nøgles Google-projekt har nået sin daglige Gemini-API-kvote. Tjek dit niveau i Google AI Studio, eller vent på den daglige nulstilling.",
	"Google temporarily rate-limited requests for this key's project. Wait a moment and try again, or check your rate limits in Google AI Studio.":
		"Google har midlertidigt begrænset hastigheden for denne nøgles projekt. Vent et øjeblik, og prøv igen, eller tjek dine grænser i Google AI Studio.",
	"Google reported that the Gemini API is not available in this key's region.":
		"Google meldte, at Gemini-API'et ikke er tilgængeligt i denne nøgles område.",
	"The Generative Language API is disabled on this key's Google Cloud project. Enable it in Google Cloud or use a key from another project.":
		"Generative Language API er slået fra på denne nøgles Google Cloud-projekt. Slå det til i Google Cloud, eller brug en nøgle fra et andet projekt.",
	"This Gemini API key has expired. Create a new key in Google AI Studio and replace it here.":
		"Denne Gemini-API-nøgle er udløbet. Opret en ny nøgle i Google AI Studio, og udskift den her.",
	"Google blocked this API key due to key restrictions. Allow the Generative Language API without referrer or IP restrictions in Google AI Studio, or replace the key here.":
		"Google blokerede denne API-nøgle på grund af nøglebegrænsninger. Tillad Generative Language API uden henvisnings- eller IP-begrænsninger i Google AI Studio, eller udskift nøglen her.",
	"Google rejected this API key as invalid. Check it in Google AI Studio or replace it here.":
		"Google afviste denne API-nøgle som ugyldig. Tjek den i Google AI Studio, eller udskift den her.",
	"Google's Gemini API is temporarily overloaded. Try again in a moment.":
		"Googles Gemini-API er midlertidigt overbelastet. Prøv igen om lidt.",
	"Google reported that billing or AI Ultra credits are not active for this key's project (Gemini 4 Neon requires paid billing, claimed credits, and a prepay balance above $0 in Google AI Studio). Check Billing in Google AI Studio, then click Check key.":
		"Google meldte, at fakturering eller AI Ultra-kredit ikke er aktiv for denne nøgles projekt (Gemini 4 Neon kræver fakturering, indløst kredit og en forudbetalt saldo over $0 i Google AI Studio). Tjek Billing i Google AI Studio, og klik på Tjek nøgle.",
	"Google returned a quota or rate limit for this key's project. Check your rate limits and spend cap in Google AI Studio, or try again shortly.":
		"Google returnerede en kvote- eller hastighedsgrænse for denne nøgles projekt. Tjek dine grænser og forbrugsgrænse i Google AI Studio, eller prøv igen om lidt.",
	"Google rejected this API key. Check that it is active and allowed to use the Generative Language API in Google AI Studio, or replace it here.":
		"Google afviste denne API-nøgle. Tjek, at den er aktiv og må bruge Generative Language API i Google AI Studio, eller udskift den her.",
	"Google reported that Gemini 4 Neon is unavailable for this key.":
		"Google meldte, at Gemini 4 Neon ikke er tilgængelig for denne nøgle.",
	"Google reported that Gemini 4 Neon is unavailable for this key or region.":
		"Google meldte, at Gemini 4 Neon ikke er tilgængelig for denne nøgle eller dette område.",
	"Google rejected the last Gemini request made with this key.":
		"Google afviste den seneste Gemini-forespørgsel med denne nøgle.",
	"Google's Gemini API had a temporary server error on the last check or run.":
		"Googles Gemini-API havde en midlertidig serverfejl ved det seneste tjek eller kørsel.",
	"Qorpera could not reach Google's Gemini API on the last check or run.":
		"Qorpera kunne ikke nå Googles Gemini-API ved det seneste tjek eller kørsel.",
	"Key verified for Gemini 4 Neon. Ready to use.": "Nøglen er bekræftet for Gemini 4 Neon. Klar til brug.",
	"Gemini API key saved and verified for Gemini 4 Neon.": "Gemini-API-nøglen er gemt og bekræftet for Gemini 4 Neon.",
	"The Gemini API key could not be checked. Try again.": "Gemini-API-nøglen kunne ikke tjekkes. Prøv igen.",
	"Check key": "Tjek nøgle",
	"Manage credits in Google AI Studio": "Administrer kredit i Google AI Studio",
	"{message} ({time})": "{message} ({time})",
	"Used in all your companies · Checked {time}": "Bruges i alle dine virksomheder · Tjekket {time}",
	"Tracked budget in {month}": "Registreret budget i {month}",
	"{remaining} left of {cap} ({spent} spent)": "{remaining} tilbage af {cap} ({spent} brugt)",
	"Google does not expose AI Studio credit balances over the API, so Qorpera tracks spend made here.":
		"Google viser ikke AI Studio-kreditsaldo via API'et, så Qorpera sporer forbruget herfra.",
	"Enter a valid Gemini API key from Google AI Studio (starting with AQ. or AIza).":
		"Skriv en gyldig Gemini-API-nøgle fra Google AI Studio (der begynder med AQ. eller AIza).",
	"Enter a monthly cap between $1 and $100,000, or leave it blank for no limit.":
		"Skriv en månedlig grænse mellem $1 og $100.000, eller lad feltet være tomt for ingen grænse.",
	"Gemini API key saved.": "Gemini-API-nøglen er gemt.",
	"Google did not accept that API key. Check it and try again.":
		"Google godtog ikke API-nøglen. Tjek den, og prøv igen.",
	"The Gemini API key could not be saved. Try again.": "Gemini-API-nøglen kunne ikke gemmes. Prøv igen.",
	"Gemini settings changed elsewhere. Refresh and try again.":
		"Gemini-indstillingerne blev ændret et andet sted. Opdater, og prøv igen.",
	"Gemini settings could not be saved. Try again.": "Gemini-indstillingerne kunne ikke gemmes. Prøv igen.",
	"Monthly spend cap saved.": "Månedlig forbrugsgrænse gemt.",
	"Gemini API key removed.": "Gemini-API-nøglen er fjernet.",
	"The Gemini API key could not be removed. Try again.": "Gemini-API-nøglen kunne ikke fjernes. Prøv igen.",
	"Paste your Gemini API key": "Indsæt din Gemini-API-nøgle",
	"No limit": "Ingen grænse",
	"Monthly spend cap (USD)": "Månedlig forbrugsgrænse (USD)",
	"Encrypted in the shared vault. Qorpera verifies the key with Google before saving and never shows it again.":
		"Krypteret i den delte boks. Qorpera bekræfter nøglen hos Google, før den gemmes, og viser den aldrig igen.",
	"Your Gemini API key could not be read.": "Din Gemini-API-nøgle kunne ikke hentes.",
	"Add API key": "Tilføj API-nøgle",
	"Use your own Gemini API key (including AI Ultra API credits) for conversations in all your companies. Background work and routines keep using your other logins.":
		"Brug din egen Gemini-API-nøgle (herunder AI Ultra API-kredit) til samtaler i alle dine virksomheder. Baggrundsarbejde og rutiner bruger fortsat dine andre logins.",
	"Gemini API keys are not available in this company yet.":
		"Gemini-API-nøgler er ikke tilgængelige i denne virksomhed endnu.",
	"Key {hint}": "Nøgle {hint}",
	"Spend in {month}": "Forbrug i {month}",
	"{spent} of {cap} · Cap reached": "{spent} af {cap} · Grænse nået",
	"{spent} · No monthly cap": "{spent} · Ingen månedlig grænse",
	"Gemini conversations are paused until next month or until you raise the cap.":
		"Gemini-samtaler er sat på pause indtil næste måned, eller indtil du hæver grænsen.",
	"Leave empty for no cap. Conversations pause instead of switching to another account when the cap is reached.":
		"Lad feltet være tomt for ingen grænse. Samtaler sættes på pause i stedet for at skifte til en anden konto, når grænsen nås.",
	"Removing…": "Fjerner…",
	"Remove key": "Fjern nøgle",

	// Connect, Disconnect, Working… and Connected (several pages)
	Services: "Tjenester",
	"Only founders and admins can connect or disconnect them.":
		"Kun stiftere og administratorer kan forbinde eller afbryde dem.",
	"Read and search the mailbox, send email.": "Læs og søg i postkassen, send e-mail.",
	"Find, read, create and update documents.": "Find, læs, opret og opdater dokumenter.",
	"Repositories, issues, pull requests and files.": "Repositories, issues, pull requests og filer.",
	"Use a personal access token instead": "Brug et personligt adgangstoken i stedet",
	"A fine-grained token with the repositories the agents may use.":
		"Et fine-grained token med de repositories, agenterne må bruge.",
	Connect: "Forbind",
	"Opening sign-in…": "Åbner login…",
	Disconnect: "Afbryd",
	"Working…": "Arbejder…",
	Connected: "Forbundet",
	"Connected as {account}": "Forbundet som {account}",
	"Connected by {member}": "Forbundet af {member}",
	"Connected as {account} by {member}": "Forbundet som {account} af {member}",
	"Available to every agent in the company, including new hires.":
		"Tilgængelig for alle virksomhedens agenter, også nyansatte.",
	"Paste the token": "Indsæt tokenet",
	"{service} token": "Token til {service}",
	"Save token": "Gem token",
	"That does not look like a token.": "Det ligner ikke et token.",
	// Digital Post (app/views/settings-digital-post.ts)
	"Digital Post could not be read.": "Digital Post kunne ikke læses.",
	"This is not a Digital Post API key. Copy the key from the receipt Administrativ Adgang shows.":
		"Det er ikke en API-nøgle til Digital Post. Kopiér nøglen fra kvitteringen i Administrativ Adgang.",
	"Digital Post is connected. Letters arrive in the Mailbox within a few minutes.":
		"Digital Post er forbundet. Breve kommer i Postkassen inden for få minutter.",
	"The key could not be saved. Check it and try again.": "Nøglen kunne ikke gemmes. Tjek den, og prøv igen.",
	"Digital Post is disconnected. Remove the Qorpera system in Administrativ Adgang too, or Digital Post keeps sending to it and moves the letters to Virk after seven days.":
		"Digital Post er afbrudt. Fjern også Qorpera-systemet i Administrativ Adgang, ellers bliver Digital Post ved med at sende til det og flytter brevene til Virk efter syv dage.",
	"Digital Post could not be disconnected. Try again.": "Digital Post kunne ikke afbrydes. Prøv igen.",
	"Connected. Checking Digital Post…": "Forbundet. Tjekker Digital Post …",
	"Digital Post refused the key. Save the key again.": "Digital Post afviste nøglen. Gem nøglen igen.",
	"Digital Post wasn't reached at the last try: {reason}": "Digital Post kunne ikke nås ved sidste forsøg: {reason}",
	"no reason given": "ingen årsag oplyst",
	"Connected · checked {when}": "Forbundet · tjekket {when}",
	"system {id}": "system {id}",
	"{count} letters": "{count} breve",
	"1 letter": "1 brev",
	"Set Qorpera up as the company's Digital Post system, in Digital Post's own Administrativ Adgang:":
		"Opsæt Qorpera som virksomhedens Digital Post-system i Digital Posts egen Administrativ Adgang:",
	"Open Administrativ Adgang": "Åbn Administrativ Adgang",
	"and sign in with MitID Erhverv. You need Digital Post's system administrator right, which the company's rights administrator gives in Rettighedsportalen.":
		"og log ind med MitID Erhverv. Du skal have rettigheden Systemadministrator i Digital Post, som virksomhedens rettighedsadministrator giver i Rettighedsportalen.",
	"Choose Systemtilslutning, Opret system, Opsæt et nyt system. Name it Qorpera and set it up as a Modtagersystem.":
		"Vælg Systemtilslutning, Opret system, Opsæt et nyt system. Kald det Qorpera, og opsæt det som Modtagersystem.",
	"Choose REST PULL and add these IP addresses:": "Vælg REST PULL, og tilføj disse IP-adresser:",
	"Under Giv din systemleverandør fuldmagt, type Qorpera's CVR:":
		"Skriv Qorperas CVR under Giv din systemleverandør fuldmagt:",
	"Activate it now, give a contact email, and press Tilslut.":
		"Aktivér det nu, angiv en kontakt-e-mail, og tryk Tilslut.",
	"Copy the API key from the receipt and paste it here.": "Kopiér API-nøglen fra kvitteringen, og indsæt den her.",
	"From then on, the company's public post comes to Qorpera instead of e-Boks, mit.dk and Virk. A letter Qorpera can't read goes to Virk after seven days.":
		"Herefter kommer virksomhedens offentlige post til Qorpera i stedet for e-Boks, mit.dk og Virk. Et brev, Qorpera ikke kan læse, går til Virk efter syv dage.",
	"Paste the API key": "Indsæt API-nøglen",
	"Digital Post API key": "API-nøgle til Digital Post",
	"Save key": "Gem nøgle",
	"Replace key": "Udskift nøgle",
	"Letters from public authorities, in the Mailbox and the company folder.":
		"Breve fra offentlige myndigheder, i Postkassen og virksomhedens mappe.",
	"Letters from public authorities (Skattestyrelsen, Erhvervsstyrelsen, the municipality) arrive in the Mailbox and the company folder, where the agents read them.":
		"Breve fra offentlige myndigheder (Skattestyrelsen, Erhvervsstyrelsen, kommunen) kommer i Postkassen og virksomhedens mappe, hvor agenterne læser dem.",
	"Not available yet: Qorpera's Digital Post connection is being set up.":
		"Ikke tilgængelig endnu: Qorperas forbindelse til Digital Post er ved at blive sat op.",
	"{count} letters couldn't be read here; Digital Post puts them in the company's Virk mailbox.":
		"{count} breve kunne ikke læses her; Digital Post lægger dem i virksomhedens postkasse på Virk.",
	"1 letter couldn't be read here; Digital Post puts it in the company's Virk mailbox.":
		"1 brev kunne ikke læses her; Digital Post lægger det i virksomhedens postkasse på Virk.",
	"Every agent in the company can read the letters.": "Alle agenter i virksomheden kan læse brevene.",
	"Only founders and admins can connect or disconnect it.":
		"Kun stiftere og administratorer kan forbinde eller afbryde den.",
	"Finishing the {service} connection…": "Afslutter forbindelsen til {service}…",
	"{service} is connected. The company's agents can use it from their next run.":
		"{service} er forbundet. Virksomhedens agenter kan bruge den fra deres næste kørsel.",
	"{service} was not connected.": "{service} blev ikke forbundet.",
	"The sign-in was cancelled before access was granted.": "Login blev annulleret, før der blev givet adgang.",
	"The sign-in took too long. Try again.": "Login tog for lang tid. Prøv igen.",
	"Google did not grant lasting access. Try again and allow all requested access.":
		"Google gav ikke varig adgang. Prøv igen, og tillad al den adgang, der bliver bedt om.",
	"The service did not complete the sign-in. Try again.": "Tjenesten gennemførte ikke login. Prøv igen.",
	"This sign-in link is no longer valid. Try again.": "Dette loginlink er ikke længere gyldigt. Prøv igen.",
	"The sign-in was finished in another browser. Start it again here.":
		"Login blev afsluttet i en anden browser. Start det igen her.",
	"The account is connected, but the company's agents could not get it yet. Disconnect it and connect it again.":
		"Kontoen er forbundet, men virksomhedens agenter kunne ikke få adgang til den endnu. Afbryd den, og forbind den igen.",
	"The company's services could not be read.": "Virksomhedens tjenester kunne ikke hentes.",
	"The sign-in could not be started. Try again.": "Login kunne ikke startes. Prøv igen.",
	"The token could not be saved. Try again.": "Tokenet kunne ikke gemmes. Prøv igen.",
	"The service could not be disconnected. Try again.": "Tjenesten kunne ikke afbrydes. Prøv igen.",

	// Company connections: webhooks and mailboxes (app/views/settings-hooks.ts)
	Webhooks: "Webhooks",
	Mailboxes: "Postkasser",
	"Only founders and admins can add, pause or remove them.":
		"Kun stiftere og administratorer kan tilføje, sætte på pause eller fjerne dem.",
	"No webhooks yet. A webhook lets another service, such as a shop or a payment provider, start the company's routines.":
		"Ingen webhooks endnu. Med en webhook kan en anden tjeneste, f.eks. en webshop eller en betalingsudbyder, starte virksomhedens rutiner.",
	"No mailboxes yet. Email sent to a company mailbox can start the company's routines.":
		"Ingen postkasser endnu. E-mail sendt til en af virksomhedens postkasser kan starte virksomhedens rutiner.",
	"The company's webhooks and mailboxes could not be read.": "Virksomhedens webhooks og postkasser kunne ikke hentes.",
	"Waiting for its signing secret": "Venter på sin signeringsnøgle",
	"Last event {time}": "Seneste hændelse {time}",
	"Last refused event {time}: {reason}": "Seneste afviste hændelse {time}: {reason}",
	"No events yet": "Ingen hændelser endnu",
	"Last email {time}": "Seneste e-mail {time}",
	"No email yet": "Ingen e-mail endnu",
	"Signed by Stripe": "Signeret af Stripe",
	"Signed by GitHub": "Signeret af GitHub",
	"Signed by its sender": "Signeret af afsenderen",
	Copy: "Kopiér",
	"Anyone with this address can send to it. Give it only to the service that sends the events.":
		"Alle med denne adresse kan sende til den. Giv den kun til den tjeneste, der sender hændelserne.",
	"The address is copied.": "Adressen er kopieret.",
	"The address could not be copied. Select it and copy it.":
		"Adressen kunne ikke kopieres. Markér den, og kopiér den.",
	Pause: "Sæt på pause",
	Resume: "Genoptag",
	"Remove the webhook {name}? Anything sent to its address afterwards is turned away.":
		"Fjern webhooken {name}? Alt, hvad der sendes til dens adresse bagefter, bliver afvist.",
	"Remove the mailbox {name}? Email sent to it afterwards does not reach the company.":
		"Fjern postkassen {name}? E-mail, der sendes til den bagefter, når ikke frem til virksomheden.",
	"It could not be changed. Try again.": "Den kunne ikke ændres. Prøv igen.",
	"Add webhook": "Tilføj webhook",
	"Add mailbox": "Tilføj postkasse",
	"Webhook name": "Webhookens navn",
	"Mailbox name": "Postkassens navn",
	"e.g. new-orders": "f.eks. nye-ordrer",
	"e.g. invoices": "f.eks. fakturaer",
	"What it is for": "Hvad den er til",
	"What it is for, e.g. new orders from the shop": "Hvad den er til, f.eks. nye ordrer fra webshoppen",
	"Lowercase letters, digits and hyphens, starting with a letter. The company's agents read what it is for when something arrives.":
		"Små bogstaver, tal og bindestreger, og den starter med et bogstav. Virksomhedens agenter læser, hvad den er til, når der kommer noget.",
	"The first part of the address: lowercase letters, digits, hyphens and underscores.":
		"Adressens første del: små bogstaver, tal, bindestreger og understregninger.",
	"The first part, then the company's part, which every address of the company ends with.":
		"Den første del og så virksomhedens del, som alle virksomhedens adresser slutter med.",
	"e.g. acme": "f.eks. acme",
	"Your email address waits for a name": "Jeres e-mailadresse venter på et navn",
	"The company's part of its addresses could not be read.": "Virksomhedens del af dens adresser kunne ikke hentes.",
	Add: "Tilføj",
	"Adding…": "Tilføjer…",
	"A webhook name is lowercase letters, digits and hyphens, and starts with a letter.":
		"Et webhooknavn består af små bogstaver, tal og bindestreger og starter med et bogstav.",
	"Names beginning with mail- belong to mailboxes.": "Navne, der begynder med mail-, hører til postkasser.",
	"A mailbox name is lowercase letters, digits, hyphens and underscores, and starts and ends with a letter or digit.":
		"Et postkassenavn består af små bogstaver, tal, bindestreger og understregninger og starter og slutter med et bogstav eller et tal.",
	"A new address is the company's handle or a name, a dot and the handle, like acme or sales.acme.":
		"En ny adresse er virksomhedens del eller et navn, et punktum og virksomhedens del, som acme eller sales.acme.",
	"Say what it is for, in one line.": "Skriv på én linje, hvad den er til.",
	"A webhook with this name already exists.": "Der findes allerede en webhook med dette navn.",
	"This address is taken.": "Denne adresse er taget.",
	"This mailbox name is reserved. Choose another.": "Dette postkassenavn er reserveret. Vælg et andet.",
	"Company mail is not set up yet.": "Virksomhedsmail er ikke sat op endnu.",
	"The company has as many webhooks and mailboxes as it can have. Remove one first.":
		"Virksomheden har så mange webhooks og postkasser, som den kan have. Fjern en først.",
	"The webhook could not be added. Try again.": "Webhooken kunne ikke tilføjes. Prøv igen.",
	"The mailbox could not be added. Try again.": "Postkassen kunne ikke tilføjes. Prøv igen.",
	"The webhook is ready. Give its address to the service that sends the events.":
		"Webhooken er klar. Giv dens adresse til den tjeneste, der sender hændelserne.",
	"The mailbox is ready. Email sent to it can start the company's routines.":
		"Postkassen er klar. E-mail sendt til den kan starte virksomhedens rutiner.",

	"Only founders and admins can see passwords.": "Kun stiftere og administratorer kan se adgangskoder.",
	"Publishing…": "Udgiver…",
	"Published {time} by {agent}": "Udgivet {time} af {agent}",
	"Published {time}": "Udgivet {time}",
	"Copy the password": "Kopiér adgangskoden",
	"The password is copied.": "Adgangskoden er kopieret.",
	"Press ⌘C to copy.": "Tryk ⌘C for at kopiere.",
	"Press Ctrl+C to copy.": "Tryk Ctrl+C for at kopiere.",
	"The password could not be read. Try again.": "Adgangskoden kunne ikke hentes. Prøv igen.",
	"More options for {name}": "Flere muligheder for {name}",
	"Save password": "Gem adgangskode",
	// A site Qorpera took down: why, in place of its link and password (own code storage step 5.1)
	"Taken down": "Taget ned",

	// What's new: the changes to the company's sites made from its code, ready to go live (app/views/whats-new.ts)
	"What's new": "Nyheder",
	"What's new could not be read.": "Nyheder kunne ikke hentes.",
	"Live now": "Live nu",
	"Not live yet": "Ikke live endnu",
	"Current version": "Nuværende version",
	"Version {version} · since {time}": "Version {version} · siden {time}",
	"Version {version} · since {time} · {name} said go": "Version {version} · siden {time} · {name} sagde ja",
	"Version {version} · since {time} · {name} went back":
		"Version {version} · siden {time} · {name} satte den live igen",
	"Version {version} · since {time} · automatic": "Version {version} · siden {time} · automatisk",
	"Version {version} · since {time} · automatic (enabled by {name})":
		"Version {version} · siden {time} · automatisk (slået til af {name})",
	"Version {version} · since {time} · went back automatically":
		"Version {version} · siden {time} · sat live igen automatisk",
	"Version {version} · since {time} · went back automatically (enabled by {name})":
		"Version {version} · siden {time} · sat live igen automatisk (slået til af {name})",
	"The browser would not copy the password.": "Browseren ville ikke kopiere adgangskoden.",
	"Only the company can open it. Go live on its page.": "Kun virksomheden kan åbne den. Gå live på dens side.",
	"Only the company can open it.": "Kun virksomheden kan åbne den.",
	"Open the site": "Åbn hjemmesiden",
	"Go back to version {version}": "Gå tilbage til version {version}",
	"Put version {version} back up? Version {current} comes off the site at once; its changes stay ready.":
		"Sæt version {version} live igen? Version {current} tages af hjemmesiden med det samme; dens ændringer er stadig klar.",
	"Go back": "Gå tilbage",
	"1 change is ready": "1 ændring er klar",
	"{count} changes are ready": "{count} ændringer er klar",
	"and 1 change behind the scenes": "og 1 ændring bag kulisserne",
	"and {count} changes behind the scenes": "og {count} ændringer bag kulisserne",
	"1 change behind the scenes": "1 ændring bag kulisserne",
	"{count} changes behind the scenes": "{count} ændringer bag kulisserne",
	"Was live before": "Har været live før",
	"Put it live": "Sæt live",
	"Put the first version live": "Sæt den første version live",
	"Not yet": "Ikke endnu",
	"Not yet: ": "Ikke endnu: ",
	"Putting it live…": "Sætter den live…",
	"Version {version} is live.": "Version {version} er live.",
	"Nothing new is ready.": "Intet nyt er klar.",
	"1 more change is not ready yet.": "1 ændring mere er ikke klar endnu.",
	"{count} more changes are not ready yet.": "{count} ændringer mere er ikke klar endnu.",
	"Founders and admins put changes live.": "Stiftere og administratorer sætter ændringer live.",
	"Something changed while you looked. Here is what is ready now.":
		"Noget har ændret sig, mens du kiggede. Her er det, der er klar nu.",
	"Something changed while you looked. Here is what is live now.":
		"Noget har ændret sig, mens du kiggede. Her er det, der er live nu.",
	"It did not go live: {why}. Nothing changed.": "Det blev ikke sat live: {why}. Intet er ændret.",
	"It did not go back: {why}. Nothing changed.": "Den blev ikke sat live igen: {why}. Intet er ændret.",
	"only founders and admins can put a version live": "kun stiftere og administratorer kan sætte en version live",
	"Qorpera was busy for a moment": "Qorpera havde travlt et øjeblik",
	"the project is no longer there": "projektet findes ikke længere",
	"something went wrong on Qorpera's side": "noget gik galt hos Qorpera",
	"This project can't get a site: the company has 10.":
		"Projektet kan ikke få en hjemmeside: virksomheden har allerede 10.",
	"The newest version could not be prepared. Qorpera is trying again.":
		"Den nyeste version kunne ikke gøres klar. Qorpera prøver igen.",
	"The newest version could not be prepared. The next change that is saved gets a new try.":
		"Den nyeste version kunne ikke gøres klar. Den næste ændring, der gemmes, får et nyt forsøg.",
	"It may not have gone live: Qorpera could not be reached. Checking…":
		"Den er måske ikke blevet sat live: Qorpera kunne ikke nås. Tjekker…",
	"It may not have gone back: Qorpera could not be reached. Checking…":
		"Den er måske ikke blevet sat live igen: Qorpera kunne ikke nås. Tjekker…",
	"Qorpera could not be reached, so it is not known whether it went live. Open this page again in a moment.":
		"Qorpera kunne ikke nås, så det vides ikke, om den blev sat live. Åbn denne side igen om lidt.",
	"Qorpera could not be reached, so it is not known whether it went back. Open this page again in a moment.":
		"Qorpera kunne ikke nås, så det vides ikke, om den blev sat live igen. Åbn denne side igen om lidt.",
	// Look first: the ready version at the site's next address, before it goes live; and a site Qorpera took down (own
	// code storage step 5.1)
	"Look first": "Se den først",
	// "A change is ready" in the agent's thread (app/views/thread-ready.ts)
	"Ready to go live": "Klar til at gå live",
	"and 1 more change": "og 1 ændring mere",
	"and {count} more changes": "og {count} ændringer mere",
	"The next version could not be opened. Try again.": "Den næste version kunne ikke åbnes. Prøv igen.",
	"The next version could not be opened: Qorpera could not be reached. Try again.":
		"Den næste version kunne ikke åbnes: Qorpera kunne ikke nås. Prøv igen.",
	"Qorpera took this site down, so it can't be opened.": "Qorpera har taget hjemmesiden ned, så den kan ikke åbnes.",
	"Only founders and admins can look at a version before it goes live.":
		"Kun stiftere og administratorer kan se en version, før den går live.",
	"Qorpera took this site down": "Qorpera har taget hjemmesiden ned",

	// Agent rules, auto-review (Settings → Company, settings-rules.ts)
	"Agent rules": "Agentregler",
	"e.g. reply to emails for me": "f.eks. svare på e-mails for mig",
	"When an agent wants to:": "Når en agent vil:",
	"It should:": "Så skal den:",
	"Allow automatically": "Tillad automatisk",
	"Ask first": "Spørg først",
	"Applies to:": "Gælder for:",
	"Only me": "Kun mig",
	"Everyone in the company": "Alle i virksomheden",
	"Add rule": "Tilføj regel",
	Action: "Handling",
	Behavior: "Adfærd",
	"Applies to": "Gælder for",
	"Edit or remove": "Rediger eller fjern",
	"Edit the rule: {rule}": "Rediger reglen: {rule}",
	"Remove the rule: {rule}": "Fjern reglen: {rule}",
	"Owners and admins change company rules.": "Ejere og administratorer ændrer virksomhedens regler.",
	Locked: "Låst",
	"Rules are not available on this cloud yet.": "Regler er ikke tilgængelige i denne sky endnu.",
	"Built-in safety checks always apply.": "Indbyggede sikkerhedstjek gælder altid.",
	// The pages, hidden and shown from the rail (views/shell.ts)
	Mailbox: "Postkasse",
	Bank: "Bank",
	"{page} could not be changed. Try again.": "{page} kunne ikke ændres. Prøv igen.",
	"Online now": "Online nu",
	"Last online {when}": "Sidst online {when}",
	"Last online 2+ weeks ago": "Sidst online for over 2 uger siden",
	"Friends {since}": "Venner {since}",
	"Close friends": "Luk venner",
	"Friends: {count} company invitations waiting": "Venner: {count} virksomhedsinvitationer venter",
	// Settings → Company → Brand (views/settings-brand.ts) and company logos (app/company-logos.ts)
	"The logo could not be removed. Try again.": "Logoet kunne ikke fjernes. Prøv igen.",
	"The logo could not be saved. Try again.": "Logoet kunne ikke gemmes. Prøv igen.",
	"Add a company logo": "Tilføj et logo",
	Brand: "Brand",
	"Change the company logo": "Skift logoet",
	"Rename the company": "Omdøb virksomheden",
	"The company's vision could not be read.": "Virksomhedens vision kunne ikke læses.",
	"Only someone who may change the company's files can rename it.":
		"Kun en, der må ændre virksomhedens filer, kan omdøbe den.",
	"The name was not accepted.": "Navnet blev ikke godtaget.",
	"Try again.": "Prøv igen.",
	"The vision kept changing while it was saved. Try again.":
		"Visionen blev ved med at ændre sig, mens den blev gemt. Prøv igen.",
	"The name could not be saved.": "Navnet kunne ikke gemmes.",
	"Choose a new logo": "Vælg et nyt logo",
	"Company logo": "Virksomhedens logo",
	"Remove logo": "Fjern logo",
	"The logo could not be removed.": "Logoet kunne ikke fjernes.",
	"The logo could not be saved.": "Logoet kunne ikke gemmes.",

	// A company's website, live, with its numbers (app/views/site-view.ts; company views step 4)
	"Open it in a new tab": "Åbn den i en ny fane",
	"Open in a new tab": "Åbn i en ny fane",
	"people here now": "personer her nu",
	"person here now": "person her nu",
	"{count} visits today": "{count} besøg i dag",
	"1 visit today": "1 besøg i dag",
	"No visits yet today": "Ingen besøg endnu i dag",
	"Last 24 hours": "Seneste døgn",
	"Visits, last 24 hours: {count}": "Besøg det seneste døgn: {count}",
	"Front page": "Forside",
	"This website isn't live any more.": "Hjemmesiden er ikke live længere.",
	"This website can't be shown here right now.": "Hjemmesiden kan ikke vises her lige nu.",
	"This website was taken offline.": "Hjemmesiden er taget offline.",
	"This website isn't live yet.": "Hjemmesiden er ikke live endnu.",
	"Try again in a moment.": "Prøv igen om et øjeblik.",
	"The domain could not be added. Try again.": "Domænet kunne ikke tilføjes. Prøv igen.",
	Diagnostics: "Diagnostik",
	"Live browser request timings, slow operations, and request IDs for this session.":
		"Live svartider, langsomme operationer og forespørgsels-id'er i browseren for denne session.",
	Requests: "Forespørgsler",
	Errors: "Fejl",
	Slow: "Langsomme",
	"P50 latency": "P50-svartid",
	"P95 latency": "P95-svartid",
	"Clear traces": "Ryd spor",
	"Copy JSON": "Kopiér JSON",
	"Slowest operations": "Langsomste operationer",
	"Live request timeline": "Live tidslinje",
	Operation: "Operation",
	Calls: "Kald",
	"No matching requests recorded yet.": "Ingen matchende forespørgsler registreret endnu.",
	"In progress": "I gang",
	"{ms} ms": "{ms} ms",
	"Retries: {count}": "Genforsøg: {count}",
	"Filter requests": "Filtrér forespørgsler",
	"Copy server trace ID {id}": "Kopiér serversporings-id {id}",
	"Copy request ID {id}": "Kopiér forespørgsels-id {id}",
	"Sign in to update your phone number.": "Log ind for at opdatere dit telefonnummer.",
	"Emergency phone numbers are not allowed.": "Nødnumre er ikke tilladt.",
	"Enter a valid phone number with country code, such as +1 415 555 0199 or +45 12 34 56 78.":
		"Indtast et gyldigt telefonnummer med landekode, f.eks. +1 415 555 0199 eller +45 12 34 56 78.",
	"+1 415 555 0199": "+45 12 34 56 78",
	"Phone number": "Telefonnummer",
	"Used when you take over a live phone call from an agent.":
		"Bruges når du overtager et live telefonopkald fra en agent.",
	"Phone number saved for call transfers.": "Telefonnummer gemt til omstilling af opkald.",
	"Phone number removed.": "Telefonnummer fjernet.",
	"Parallel Claude sessions": "Parallelle Claude-sessioner",
	"Room for 1 agent": "Plads til 1 agent",
	"Room for {count} agents": "Plads til {count} agenter",
	"Room is not known yet": "Pladsen kendes ikke endnu",
	"{left}% of the plan is left for this company until {when}, and each agent uses about {speed}% an hour.":
		"Virksomheden har {left}% af abonnementet tilbage indtil {when}, og hver agent bruger ca. {speed}% i timen.",
	"Two for now. How fast agents use this plan is known after about 40 hours of agent work.":
		"Foreløbig to. Efter ca. 40 timers agentarbejde ved vi, hvor hurtigt agenterne bruger abonnementet.",
	"This company has used its share. The plan starts afresh {when}.":
		"Virksomheden har brugt sin andel. Abonnementet starter forfra {when}.",
	"The plan is used up. It starts afresh {when}.": "Abonnementet er brugt op. Det starter forfra {when}.",
	"The last 10% is kept free until 12 hours before the plan starts afresh {when}.":
		"De sidste 10% holdes fri indtil 12 timer før, abonnementet starter forfra {when}.",
	"This company's model has reached its own limit on the plan.":
		"Virksomhedens model har nået sin egen grænse på abonnementet.",
	"The number comes with the next reading of the plan.": "Tallet kommer, næste gang abonnementets forbrug aflæses.",
	"This company's share of the plan": "Virksomhedens andel af abonnementet",
	"Your other companies have {percent}% of it.": "Dine andre virksomheder har {percent}% af det.",
	"Shown for now only: it starts and stops no work.": "Vises kun indtil videre: Det starter og stopper intet arbejde.",
	"Work this company starts by itself takes these places, and waits when none is free.":
		"Arbejde, virksomheden selv sætter i gang, tager disse pladser og venter, når der ikke er nogen ledig.",
	"{plans} plans together: room for {count} agents": "{plans} abonnementer tilsammen: plads til {count} agenter",
	"New work this company starts by itself takes the plan that starts afresh first, and stays on it. The limit under Parallel Claude sessions holds for all plans together.":
		"Nyt arbejde, virksomheden selv sætter i gang, tager det abonnement, der først starter forfra, og bliver på det. Grænsen under Parallelle Claude-sessioner gælder for alle abonnementer tilsammen.",
	"For work this company starts by itself. What you start goes to the login marked In use.":
		"Til arbejde, virksomheden selv sætter i gang. Det, du starter, går til det login, der er markeret I brug.",
	Pace: "Tempo",
	"Even all week": "Jævnt hele ugen",
	"Most in the first half of the week": "Mest i første halvdel af ugen",
	"Most by day": "Mest om dagen",
	"First half of the week and by day": "Første halvdel af ugen og om dagen",
	"The week is the plan's own. Day is 8 to 24.": "Ugen er abonnementets egen. Dag er kl. 8 til 24.",
	"The plan's share could not be saved. Try again.": "Andelen kunne ikke gemmes. Prøv igen.",
	"{count} (default)": "{count} (standard)",
	"Parallel Claude session limit could not be saved. Try again.":
		"Grænsen for parallelle Claude-sessioner kunne ikke gemmes. Prøv igen.",
	"DNS records, cache purges and edge analytics for your domains.":
		"DNS-poster, cache-rydning og edge-analyse for dine domæner.",
	"Connect with API token": "Forbind med API-token",
	"A scoped Cloudflare API token with Zone Read, DNS Edit and Cache Purge.":
		"Et afgrænset Cloudflare API-token med Zone Read, DNS Edit og Cache Purge.",
	"Monthly limit (USD)": "Månedlig grænse (USD)",
	"Set a monthly limit from $1 to $100,000, or choose No limit.":
		"Sæt en månedlig grænse fra 1 til 100.000 dollars, eller vælg Ingen grænse.",
	"New Claude work then uses the key instead of {account}.":
		"Så bruger nyt Claude-arbejde nøglen i stedet for {account}.",
	"New Claude API key": "Ny Claude API-nøgle",
	"Paste your key, sk-ant-api03-…": "Sæt din nøgle ind, sk-ant-api03-…",
	"Use Claude for new chats and coding": "Brug Claude til nye chats og kodning",
	"The key is not shown again.": "Nøglen bliver ikke vist igen.",
	"Make a key at Anthropic": "Lav en nøgle hos Anthropic",
	"The key then pays for {chats} in new chats and {coding} for coding, which you already chose.":
		"Så betaler nøglen for {chats} i nye chats og {coding} til kodning, som du allerede har valgt.",
	"The key then pays for {model} in new chats, which you already chose.":
		"Så betaler nøglen for {model} i nye chats, som du allerede har valgt.",
	"The key then pays for {model} for coding, which you already chose.":
		"Så betaler nøglen for {model} til kodning, som du allerede har valgt.",
	"Paste your key first.": "Sæt din nøgle ind først.",
	"That is not an Anthropic API key. A key starts with sk-ant-api03-.":
		"Det er ikke en Anthropic API-nøgle. En nøgle begynder med sk-ant-api03-.",
	"That is another kind of Anthropic key. Make an ordinary API key and paste it here.":
		"Det er en anden slags Anthropic-nøgle. Lav en almindelig API-nøgle, og sæt den ind her.",
	"This key works in several workspaces. Make a key for one workspace and paste it here.":
		"Nøglen gælder for flere workspaces. Lav en nøgle til ét workspace, og sæt den ind her.",
	"This key can't use Claude Opus. Check at Anthropic what the key may use.":
		"Nøglen kan ikke bruge Claude Opus. Tjek hos Anthropic, hvad nøglen må bruge.",
	"Your Claude organisation does not allow Opus 5.6, so the key was not saved. The model normally needs 30-day data retention. Ask the organisation's admin to allow it, then paste the key again.":
		"Din Claude-organisation tillader ikke Opus 5.6, så nøglen blev ikke gemt. Modellen kræver normalt, at data gemmes i 30 dage. Bed organisationens administrator om at tillade den, og sæt så nøglen ind igen.",
	"Anthropic did not accept this key. Check it and paste it again.":
		"Anthropic godtog ikke nøglen. Tjek den, og sæt den ind igen.",
	"That is an API key, not the code from Claude. Add it with Add account, Claude API key.":
		"Det er en API-nøgle, ikke koden fra Claude. Tilføj den med Tilføj konto, Claude API-nøgle.",
	"That is an API key, not the code from Claude.": "Det er en API-nøgle, ikke koden fra Claude.",
	"Qorpera could not see whether the key was saved. Press Refresh before you try again.":
		"Qorpera kunne ikke se, om nøglen blev gemt. Tryk på Opdater, før du prøver igen.",
	"The key could not be saved. Paste it and try again.": "Nøglen kunne ikke gemmes. Sæt den ind, og prøv igen.",
	"The key is saved and in use. Choose Claude under Default models to use it for new chats and coding.":
		"Nøglen er gemt og i brug. Vælg Claude under Standardmodeller for at bruge den til nye chats og kodning.",
	"The key is saved.": "Nøglen er gemt.",
	"The key is saved. Anthropic could not check it yet.": "Nøglen er gemt. Anthropic kunne ikke tjekke den endnu.",
	"The monthly limit could not be saved. Try again.": "Den månedlige grænse kunne ikke gemmes. Prøv igen.",
	"Change limit": "Skift grænse",
	"{used} of {limit} this month (Qorpera's estimate)": "{used} af {limit} denne måned (Qorperas skøn)",
	"{used} this month (Qorpera's estimate)": "{used} denne måned (Qorperas skøn)",
	"This key no longer works. Replace it with a new one.": "Nøglen virker ikke længere. Udskift den med en ny.",
	"Not in use.": "Ikke i brug.",
	"Remove this key?": "Vil du fjerne nøglen?",
	"New Claude work moves to {email}.": "Nyt Claude-arbejde flytter til {email}.",
	"Pick the login new Claude work uses.": "Vælg det login, nyt Claude-arbejde skal bruge.",
	"Chats, routines and waiting work on this key stop. Routines stay paused until you turn them on again.":
		"Samtaler, rutiner og ventende arbejde på nøglen stopper. Rutinerne er på pause, til du slår dem til igen.",
	"The key still exists at Anthropic. Delete it there too.": "Nøglen findes stadig hos Anthropic. Slet den også dér.",
	"You can use your API key for new Claude work instead.":
		"Du kan bruge din API-nøgle til nyt Claude-arbejde i stedet.",
	"Sign out and use the key": "Log ud, og brug nøglen",
	"Default for background workers, coding sessions, Studio, and Ops. A Claude model runs on your Claude API key.":
		"Standard til baggrundsmedarbejdere, kodesessioner, Studio og Ops. En Claude-model kører på din Claude API-nøgle.",
	"You already have a Claude API key, so this one was not saved. Use Replace key on it instead.":
		"Du har allerede en Claude API-nøgle, så denne blev ikke gemt. Brug Udskift nøgle på den i stedet.",
	"The key you were replacing is gone. Add the new one with Add account.":
		"Den nøgle, du var ved at udskifte, er væk. Tilføj den nye med Tilføj konto.",
	"Websites the agents may reach": "Websteder, agenterne må nå",
	"In force. Every server your agents run on holds it.": "Gælder. Alle servere, dine agenter kører på, holder den.",
	"Saved. It is in force within a minute.": "Gemt. Den gælder inden for et minut.",
	"Saved, but not in force. The servers do not hold it yet, so the agents can still reach all websites.":
		"Gemt, men gælder ikke. Serverne holder den ikke endnu, så agenterne kan stadig nå alle websteder.",
	"Add a website": "Tilføj et websted",
	"“{name}” is refused by what stands in the file by hand.":
		"»{name}« er afvist af det, der står skrevet i filen i hånden.",
	"“{name}” is on the list already.": "»{name}« står allerede på listen.",
	"The list takes at most {count} names.": "Listen kan højst have {count} navne.",
	"Somebody has changed it meanwhile. This is how it stands now.": "Nogen har ændret det imens. Sådan står det nu.",
	"The servers do not hold such a list yet. Once you save it, it stops nothing until they do.":
		"Serverne holder ikke sådan en liste endnu. Når du har gemt den, stopper den ikke noget, før de gør.",
	"When you save, work that is going on is cut off from everything else at once.":
		"Når du gemmer, bliver arbejde, der er i gang, straks afskåret fra alt andet.",
	"The list is empty. Then the agents can reach no website at all.":
		"Listen er tom. Så kan agenterne slet ikke nå noget websted.",
	"What is written in QorperaOS/rules/network.toml can not be read, so it can not be changed here.":
		"Det, der står i QorperaOS/rules/network.toml, kan ikke læses, så det kan ikke ændres her.",
	"Reading which websites the agents may reach.": "Læser, hvilke websteder agenterne må nå.",
	"It goes for the machines your agents work on: their browser, their programs and their code.":
		"Det gælder de maskiner, dine agenter arbejder på: deres browser, deres programmer og deres kode.",
	"Always refused, written in the file by hand: {names}": "Altid afvist, skrevet i filen i hånden: {names}",
	"Only an owner or an admin changes this.": "Kun en ejer eller administrator kan ændre det.",
	"All websites": "Alle websteder",
	"Only those on the list": "Kun dem på listen",
	"The list": "Listen",
	"only what is under it": "kun det, der ligger under",
	"There is nothing on the list.": "Der står ikke noget på listen.",
	"A name goes for everything under it as well: example.com also opens shop.example.com.":
		"Et navn gælder også alt under det: eksempel.dk åbner også butik.eksempel.dk.",
	"Often needed by a company that builds websites": "Det har en virksomhed, der bygger websteder, ofte brug for",
	"What that means": "Det betyder",
	"The agents can open no other pages and fetch nothing from them.":
		"Agenterne kan ikke åbne andre sider og ikke hente noget fra dem.",
	"Only https works. Git over SSH and packages over plain http, as apt often fetches them, stop also on a website on the list.":
		"Kun https virker. Git over SSH og pakker over almindelig http, som apt tit henter dem, stopper også på et websted på listen.",
	"Searching the web still works, because the AI's provider does it. So do mail and the accounts you have connected: the list does not hold them back.":
		"Søgning på nettet virker stadig, for den laver AI-leverandøren. Det gør mail og de konti, I har forbundet, også: Listen holder dem ikke tilbage.",
	"A page where anybody can write is still a way out, GitHub and npm too.":
		"En side, hvor alle kan skrive, er stadig en vej ud, også GitHub og npm.",
	"The websites were not saved.": "Webstederne blev ikke gemt.",
	"“{typed}” is an address in numbers, and those change. Write the name of the website.":
		"»{typed}« er en adresse i tal, og dem skifter et websted. Skriv navnet på webstedet.",
	"“{typed}” is no website on the internet. The agents' machines can not open it, listed or not.":
		"»{typed}« er ikke et websted på internettet. Agenternes maskiner kan ikke åbne det, hverken med eller uden listen.",
	"“{typed}” is ours and need not be listed. What the agents need from us goes another way.":
		"»{typed}« er vores og skal ikke på listen. Det, agenterne bruger fra os, går en anden vej.",
	"“{typed}” is not the name of a website. Write it like example.com.":
		"»{typed}« er ikke navnet på et websted. Skriv det som eksempel.dk.",
	"Without it they can not fetch the parts that most websites are built from.":
		"Uden den kan de ikke hente de dele, de fleste websteder er bygget af.",
	"Without it they can not fetch code and programs that others have put there.":
		"Uden den kan de ikke hente kode og programmer, som andre har lagt der.",
	"Without it they can not fetch parts for programs in Python.":
		"Uden den kan de ikke hente dele til programmer i Python.",
	"Without it they can not fetch ready-made machines, such as a database to try things on.":
		"Uden den kan de ikke hente færdige maskiner, for eksempel en database at prøve på.",
	"example.com": "eksempel.dk",
	npm: "npm",
	Python: "Python",
	Docker: "Docker",
	"A website that shares its address with one on the list can still be reached.":
		"Et websted, der deler adresse med et på listen, kan stadig nås.",
	"Saved, but not in force on every server. Do not count on it until it says so here.":
		"Gemt, men den gælder ikke på alle servere. Regn ikke med den, før det står her.",
	"“{typed}” is no single website, but an ending that many share. Write the whole name.":
		"»{typed}« er ikke ét websted, men en endelse, som mange deler. Skriv hele navnet.",
	"The agents can not fetch the parts the projects are built from, and work that needs them does not get through.":
		"Agenterne kan ikke hente de dele, projekterne er bygget af, og arbejde, der skal bruge dem, kommer ikke igennem.",
};
