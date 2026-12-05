// Deciding a job's language from its title alone, without fetching anything — but only in
// one direction. A title that is clearly *not* English almost always means a description
// that isn't either: nobody writes "Softwareentwickler" above an English posting. An
// English title means nothing of the sort — LinkedIn in Germany is full of "Senior Software
// Engineer (m/w/d)" above a German description — so an English or unclear title returns
// null and the caller fetches the description as before.
//
// That asymmetry is what makes this safe to trust without a description. The cost of a
// miss is one request; the cost of a false hit is a job hidden that the user wanted. So
// everything here is tuned for precision, and anything unsure says null.
//
// Never persisted (see jobCard.ts): it's free to recompute from the card on every rescan,
// and keeping it out of storage means a real description always wins the moment one
// arrives — from a lookup, or from the user opening the job.
//
// Not n-gram detection on purpose. languagedetect on a four-word title is close to noise —
// "Senior Java Developer" comes back as anything — which is why titles were excluded from
// detection entirely until now. A curated list of words that only appear in non-English
// titles is less clever and far more predictable.

// Words that show up in English titles *in non-English postings* are deliberately absent:
// gender markers like "(m/w/d)" or "(H/F)" are legal boilerplate in Germany and France and
// get stuck on English postings too, and loanwords (Senior, Software, Manager, Trainee,
// Developer) appear in German titles all the time.
interface Markers {
  words: string[]
  // For languages that build compounds — "Backendentwickler", "Projektleider" — matched
  // with endsWith, so the stem catches the whole family.
  suffixes?: string[]
}

const LATIN_MARKERS: Record<string, Markers> = {
  de: {
    words: [
      'werkstudent', 'werkstudentin', 'praktikant', 'praktikantin', 'praktikum', 'ausbildung',
      'auszubildende', 'auszubildender', 'azubi', 'fachkraft', 'assistenz', 'vertrieb',
      'verkäufer', 'verkäuferin', 'buchhalter', 'buchhalterin', 'erzieher', 'erzieherin',
      'elektriker', 'elektrikerin', 'mechatroniker', 'monteur', 'und', 'für', 'oder', 'bereich',
      'schwerpunkt', 'teilzeit', 'vollzeit', 'befristet', 'unbefristet', 'stellvertretende',
      'stellvertretender'
    ],
    suffixes: [
      'entwickler', 'entwicklerin', 'leiter', 'leiterin', 'berater', 'beraterin', 'mitarbeiter',
      'mitarbeiterin', 'techniker', 'technikerin', 'kaufmann', 'kauffrau', 'sachbearbeiter',
      'sachbearbeiterin', 'referent', 'referentin', 'informatiker', 'informatikerin',
      'entwicklung', 'verwaltung', 'beratung', 'betreuer', 'betreuerin'
    ]
  },
  fr: {
    words: [
      'développeur', 'développeuse', 'ingénieur', 'ingénieure', 'chargé', 'chargée', 'responsable',
      'stagiaire', 'alternance', 'alternant', 'alternante', 'conseiller', 'conseillère', 'vendeur',
      'vendeuse', 'technicien', 'technicienne', 'comptable', 'gestionnaire', 'directeur',
      'directrice', 'infirmier', 'infirmière', 'logiciel', 'données', 'réseau', 'sécurité', 'équipe',
      'employé', 'employée', 'opérateur', 'opératrice', 'préparateur', 'préparatrice', 'monteur'
    ]
  },
  es: {
    words: [
      'desarrollador', 'desarrolladora', 'ingeniero', 'ingeniera', 'becario', 'becaria', 'jefe',
      'jefa', 'encargado', 'encargada', 'ventas', 'prácticas', 'desarrollo', 'atención',
      'responsable', 'técnico', 'técnica', 'programador', 'programadora', 'gerente',
      'administrativo', 'administrativa', 'analista'
    ]
  },
  pt: {
    words: [
      'desenvolvedor', 'desenvolvedora', 'engenheiro', 'engenheira', 'estagiário', 'estagiária',
      'estágio', 'atendente', 'vendas', 'desenvolvimento', 'técnico', 'técnica', 'programador',
      'programadora', 'gerente', 'administrativo', 'administrativa', 'analista'
    ]
  },
  it: {
    words: [
      'sviluppatore', 'sviluppatrice', 'ingegnere', 'tirocinio', 'tirocinante', 'stagista',
      'addetto', 'addetta', 'impiegato', 'impiegata', 'responsabile', 'commesso', 'commessa',
      'magazziniere', 'tecnico', 'sviluppo', 'analista'
    ]
  },
  nl: {
    words: [
      'verkoper', 'stagiair', 'vacature', 'functie', 'verpleegkundige', 'voor', 'bij', 'monteur'
    ],
    suffixes: ['medewerker', 'medewerkster', 'ontwikkelaar', 'beheerder', 'leider', 'adviseur', 'begeleider']
  },
  pl: {
    words: [
      'programista', 'programistka', 'inżynier', 'specjalista', 'specjalistka', 'kierownik',
      'kierowniczka', 'sprzedawca', 'pracownik', 'praktykant', 'praktykantka', 'stażysta',
      'stażystka', 'księgowa', 'księgowy', 'młodszy', 'starszy', 'oraz'
    ]
  },
  sv: {
    words: ['ingenjör', 'säljare', 'och', 'medarbetare', 'konsult'],
    suffixes: ['utvecklare', 'projektledare']
  },
  no: { words: ['ingeniør', 'medarbeider'], suffixes: ['utvikler', 'prosjektleder'] },
  da: { words: ['ingeniør', 'medarbejder'], suffixes: ['udvikler', 'projektleder'] },
  fi: {
    words: ['insinööri', 'myyjä', 'asiantuntija', 'suunnittelija', 'harjoittelija'],
    suffixes: ['kehittäjä']
  },
  cs: { words: ['vývojář', 'inženýr', 'vedoucí', 'programátor'] },
  sk: { words: ['vývojár', 'inžinier', 'vedúci', 'programátor'] },
  tr: { words: ['geliştirici', 'yazılım', 'mühendis', 'mühendisi', 'uzman', 'uzmanı', 'sorumlusu', 'stajyer', 'satış'] },
  ro: { words: ['dezvoltator', 'inginer', 'programator', 'și'] },
  hu: { words: ['mérnök', 'és', 'munkatárs', 'értékesítő'], suffixes: ['fejlesztő'] },
  hr: { words: ['inženjer', 'voditelj', 'suradnik', 'programer'] },
  sr: { words: ['inženjer', 'saradnik', 'programer'] },
  lt: { words: ['programuotojas', 'inžinierius', 'vadovas'] },
  lv: { words: ['programmētājs', 'inženieris', 'vadītājs'] },
  id: { words: ['pengembang', 'insinyur', 'karyawan', 'lowongan', 'penjualan'] }
}

// Words that only an *English-written* title would contain, as opposed to English loanwords
// that German or Dutch titles borrow. Used as a counterweight: "Working Student /
// Werkstudent Data Science" has one German marker and two English ones, and is very often an
// English posting that mentions the legal term — so it doesn't get decided from the title.
const ENGLISH_ONLY = new Set([
  'and', 'with', 'for', 'the', 'of', 'to', 'at', 'working', 'student', 'students', 'intern',
  'internship', 'apprentice', 'apprenticeship'
])

const WORD_RE = /\p{L}+/gu

// A non-Latin script settles it, provided it is most of the title. The share threshold is
// what keeps "Senior Software Engineer – 東京" (an English title with the city written in
// kanji) from being read as Chinese.
const MIN_SCRIPT_SHARE = 0.4

function scriptLanguage(title: string): string | null {
  const letters = title.match(WORD_RE)?.join('') ?? ''
  if (!letters) return null
  const share = (re: RegExp): number => (letters.match(re)?.length ?? 0) / letters.length

  // Kana exists only in Japanese, so even a small share is conclusive — and a Japanese title
  // is mostly kanji, which on its own would read as Chinese.
  if (share(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) >= 0.1) return 'ja'
  if (share(/\p{Script=Hangul}/gu) >= MIN_SCRIPT_SHARE) return 'ko'
  if (share(/\p{Script=Han}/gu) >= MIN_SCRIPT_SHARE) return 'zh'
  if (share(/\p{Script=Hebrew}/gu) >= MIN_SCRIPT_SHARE) return 'he'
  if (share(/\p{Script=Greek}/gu) >= MIN_SCRIPT_SHARE) return 'el'
  if (share(/\p{Script=Thai}/gu) >= MIN_SCRIPT_SHARE) return 'th'
  if (share(/\p{Script=Devanagari}/gu) >= MIN_SCRIPT_SHARE) return 'hi'
  if (share(/\p{Script=Arabic}/gu) >= MIN_SCRIPT_SHARE) {
    // Persian and Urdu share the script; their extra letters mean "not Arabic", and neither
    // is a filter option, so say nothing rather than guess.
    return /[پچژگٹڈڑںے]/.test(letters) ? null : 'ar'
  }
  if (share(/\p{Script=Cyrillic}/gu) >= MIN_SCRIPT_SHARE) {
    // Cyrillic covers several filter languages. Only letters unique to one of them decide;
    // a title that shows none of them is left to the description.
    if (/[іїєґ]/i.test(letters)) return 'uk'
    if (/[ђјљњћџ]/i.test(letters)) return 'sr'
    if (/[ыэё]/i.test(letters)) return 'ru'
    return null
  }
  // Vietnamese's stacked tone marks and ơ/ư/đ exist in no other filter language.
  if (/[đơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i.test(letters)) return 'vi'
  return null
}

function latinLanguage(title: string): string | null {
  const tokens = title.toLowerCase().match(WORD_RE) ?? []
  const scores = new Map<string, number>()
  let englishOnly = 0

  for (const token of tokens) {
    if (ENGLISH_ONLY.has(token)) englishOnly += 1
    // A token votes once per language, however many of that language's lists it hits.
    for (const [language, markers] of Object.entries(LATIN_MARKERS)) {
      const hit =
        markers.words.includes(token) ||
        (markers.suffixes ?? []).some((suffix) => token.endsWith(suffix))
      if (hit) scores.set(language, (scores.get(language) ?? 0) + 1)
    }
  }

  let best: string | null = null
  let bestScore = 0
  let isTied = false
  for (const [language, score] of scores) {
    if (score > bestScore) {
      best = language
      bestScore = score
      isTied = false
    } else if (score === bestScore) {
      isTied = true
    }
  }
  // A word shared by two languages ("técnico", "monteur") votes for both, so it can never
  // decide on its own — only a word unique to one language breaks the tie. And English
  // function words outweighing the markers means a mixed title, which goes to the
  // description.
  if (!best || isTied || bestScore <= englishOnly) return null
  return best
}

// The language this title is clearly written in, or null when it's English, mixed, or
// unclear. Null is the common, safe answer: it means "fetch the description".
export function detectLanguageFromTitle(title: string): string | null {
  return scriptLanguage(title) ?? latinLanguage(title)
}
