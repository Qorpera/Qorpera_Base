/* Danish interface text, keyed by the English source exactly as the code
 * passes it to t() / uiText(). One file per area of the app; a key lives in
 * one file only (test/translations.test.ts checks). Wording follows
 * qorpera.com. */
/** Words and labels every area uses. */
export const SHARED: Record<string, string> = {
	General: "Generelt",
	Company: "Virksomhed",
	Account: "Konto",
	Retry: "Prøv igen",
	"Loading…": "Henter…",
	// Plan & usage and the thread both say it.
	"Out of computer hours. New work waits and starts by itself once hours are added.":
		"Ingen computertimer tilbage. Nyt arbejde venter og starter af sig selv, når der er tilføjet timer.",
	Appearance: "Udseende",
	Theme: "Tema",
	Light: "Lys",
	Dark: "Mørk",
	Language: "Sprog",
	"Follow system": "Følg systemet",
	English: "Engelsk",
	Danish: "Dansk",
	Close: "Luk",
	"Sign out": "Log ud",
	Feedback: "Feedback",
	"Share feedback": "Del feedback",
	"Staff at work": "Agenter på arbejde",
	"Company File": "Virksomhedsfilen",
	"Account and settings": "Konto og indstillinger",
	Friends: "Venner",
	"New agent": "Ny agent",
	Cancel: "Annuller",
	Back: "Tilbage",
	Open: "Åbn",
	"Opening the PDF…": "Åbner PDF'en…",
	"The PDF could not be read just now. Close it and open it again, or download it.":
		"PDF'en kunne ikke læses lige nu. Luk den og åbn den igen, eller hent den.",
	"This file is named like a PDF, but it isn't one.": "Filen hedder .pdf, men er ikke en PDF.",
	"This PDF asks for a password. Download it to read it.": "PDF'en kræver en adgangskode. Hent den for at læse den.",
	"This PDF is damaged and can't be shown. Download it to try another reader.":
		"PDF'en er beskadiget og kan ikke vises. Hent den for at prøve et andet program.",
	"This PDF is too heavy to show here. Download it to read it.":
		"PDF'en er for tung til at blive vist her. Hent den for at læse den.",
	"This PDF is too large to show here. Download it to read it.":
		"PDF'en er for stor til at blive vist her. Hent den for at læse den.",
	"What shows a PDF could not be loaded just now. Try again in a moment, or download the PDF.":
		"Det, der viser PDF'er, kunne ikke indlæses lige nu. Prøv igen om lidt, eller hent PDF'en.",
	"Show the PDF": "Vis PDF'en",
	"Page {page} of {pages}": "Side {page} af {pages}",
	Larger: "Større",
	Smaller: "Mindre",
	"Only the first {shown} of {pages} pages are shown here. Download the PDF to read them all.":
		"Kun de første {shown} af {pages} sider vises her. Hent PDF'en for at læse dem alle.",
	"Parts of this PDF could not be drawn. Download it to see all of it.":
		"Dele af PDF'en kunne ikke tegnes. Hent den for at se det hele.",
	Remove: "Fjern",
	Send: "Send",
	Settings: "Indstillinger",
	Agent: "Agent",
	Agents: "Agenter",
	Conversation: "Samtale",
	Message: "Besked",
	"Group chat": "Gruppechat",
	"Try again": "Prøv igen",
};
