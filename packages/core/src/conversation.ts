/**
 * Zero-model conversational-memory scoring for dialogue transcripts.
 *
 * Turn-taking logs (chat sessions, support threads, dated interviews) differ
 * from prose passages in two ways a bag-of-words scorer misses:
 *
 *  1. a fact is stated in one short turn inside a long transcript, so
 *     whole-document length normalisation dilutes it; and
 *  2. the user's own turns state personal facts and preferences, while
 *     assistant turns answer questions about what the assistant said.
 *
 * This module extracts dialogue turns (English and German markers), scores the
 * best local turn/sentence against the query's content concepts, and gives a
 * small bounded boost to everyday lexical concepts (a compact general-domain
 * thesaurus, never a corpus vocabulary). Everything is pure string work with
 * no I/O and no clock dependence.
 */

import { isFirstPersonPersonal } from "./decompose.ts";
import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";
import {
  classifyConversationalCoverageNeed,
  extractQueryFacets,
} from "./p66-multisession-coverage.ts";

export type ConversationRole = "user" | "assistant" | "other";

export interface ConversationTurn {
  role: ConversationRole;
  content: string;
}

export interface ConversationRecallScore {
  /** True when the text contains dialogue turn markers. */
  transcript: boolean;
  /** Best role-weighted concept coverage of a local turn/sentence, in [0, 1]. */
  score: number;
  /** Best exact-stem-only coverage (no thesaurus expansion), in [0, 1]. */
  primaryCoverage: number;
  /** Role of the winning local unit. */
  bestRole: ConversationRole;
}

/** Weight of the first thesaurus-expanded match relative to an exact match. */
const EXPANSION_MATCH_BASE = 0.6;
/** Extra credit per additional distinct synonym from the same concept group. */
const EXPANSION_EXTRA_STEP = 0.1;
/** Cap for one expanded concept matched through several distinct synonyms. */
const EXPANSION_MATCH_CAP = 0.95;
/** Turn-weight for the role that usually carries the answer. */
const PRIMARY_ROLE_WEIGHT = 1.0;
/** Turn-weight for the other role (kept visible, slightly discounted). */
const SECONDARY_ROLE_WEIGHT = 0.88;
/** Bonus for consecutive query content bigrams present in the same turn. */
const PHRASE_ADJACENCY_WEIGHT = 1.0;
/** Blend of the role-union (all user turns / all assistant turns) score. */
const ROLE_UNION_BLEND = 1.0;
/** Small prior for a user-stated fact when the query asks about the speaker. */
const USER_FACT_BONUS = 0.08;
/** Past-tense personal fact / event cues that carry remembered facts. */
const FACT_SENTENCE_CUE =
  /\b(?:by the way|oh,? and|speaking of|just|yesterday|today|ago|last (?:week|month|year|weekend|saturday|sunday|night|monday|tuesday|wednesday|thursday|friday)|recently|finally|already|attended|visited|went|got back|bought|purchased|fixed|replaced|finished|started|completed|joined|saw|watched|made|took|had|did|received|gave|ordered|ran|drove|flew|met|tried)\b/u;
/** Generic recommendation / planning framing with no remembered event yet. */
const PLANNING_SENTENCE_CUE =
  /\b(?:can you (?:recommend|suggest|help|give|tell)|could you|do you know|any suggestions|any (?:tips|advice)|wondering|planning|thinking of|looking for|want to|would like|interested in|help me)\b/iu;
/** Blend of primary-only coverage into the final turn score. */
const PRIMARY_COVERAGE_WEIGHT = 0.18;
/** Numeric age-expression bonus for "how many years older/younger" questions. */
const AGE_EXPRESSION_BONUS = 0.2;
/** Hard cap on turns/sentences scored per document (deterministic, bounded). */
const MAX_LOCAL_UNITS = 240;

/**
 * Framing / low-information conversational query words carry less concept
 * weight than the topical nouns and verbs they frame ("Can you suggest some
 * activities ..." is about activities, not the verb "suggest").
 */
const CONCEPT_WEIGHT_OVERRIDES = new Map<string, number>(
  Object.entries({
    suggest: 0.15,
    recommend: 0.15,
    useful: 0.15,
    helpful: 0.2,
    remind: 0.2,
    tell: 0.2,
    name: 0.7,
    new: 0.45,
    good: 0.2,
    thing: 0.35,
    way: 0.3,
    want: 0.4,
    need: 0.4,
    like: 0.45,
    weekend: 0.6,
    current: 0.55,
    earlier: 0.4,
    previous: 0.4,
    discuss: 0.25,
    talk: 0.3,
    mention: 0.3,
    say: 0.25,
    provide: 0.25,
    give: 0.3,
    list: 0.4,
    ask: 0.25,
    think: 0.25,
    remember: 0.35,
    make: 0.35,
    sure: 0.2,
    choose: 0.35,
    together: 0.3,
    upcoming: 0.35,
    getting: 0.3,
    start: 0.3,
    look: 0.3,
    try: 0.35,
    feel: 0.35,
    bit: 0.15,
    tip: 0.5,
    find: 0.3,
    interesting: 0.35,
    different: 0.45,
    include: 0.3,
    including: 0.3,
    set: 0.35,
    friend: 0.5,
    kid: 0.5,
    passed: 0.45,
    consecutive: 0.45,
    row: 0.35,
    day: 0.55,
    week: 0.55,
    month: 0.55,
    year: 0.6,
    hour: 0.7,
    minute: 0.7,
    time: 0.45,
    ago: 0.2,
    pass: 0.3,
    first: 0.35,
    second: 0.25,
    event: 0.55,
    date: 0.35,
    recent: 0.4,
    past: 0.35,
    last: 0.3,
    next: 0.25,
    total: 0.5,
    approximate: 0.25,
    approx: 0.25,
    actual: 0.25,
    times: 0.45,
    made: 0.35,
    sold: 0.8,
    sell: 0.8,
    selling: 0.8,
  }).map(([word, weight]) => [retrievalStem(word), weight]),
);
/** Weight multiplier for the head noun of a "how many/much <noun>" query. */
const QUESTION_FOCUS_MULTIPLIER = 2.1;
const FOCUS_SKIP_WORDS = new Set([
  "total",
  "more",
  "less",
  "different",
  "new",
  "other",
  "old",
  "many",
  "much",
  "long",
  "day",
  "days",
  "week",
  "weeks",
  "month",
  "months",
  "year",
  "years",
  "hour",
  "hours",
  "minute",
  "minutes",
  "time",
  "times",
  "dollar",
  "dollars",
  "piece",
  "pieces",
  "item",
  "items",
  "made",
  "make",
  "spent",
  "spend",
  "paid",
  "pay",
  "bought",
  "buy",
  "raised",
  "raise",
  "saved",
  "save",
  "earned",
  "earn",
  "got",
  "get",
  "used",
  "use",
  "seen",
  "saw",
  "attended",
  "attend",
  "visited",
  "visit",
  "played",
  "play",
  "watched",
  "watch",
  "read",
  "wrote",
  "built",
  "sold",
  "sell",
  "traveled",
  "travel",
  "drove",
  "drive",
  "slept",
  "sleep",
  "run",
  "ran",
]);

/** Contraction clitics that survive `[\p{L}\p{N}]+` tokenization. */
const CLITIC_TOKENS = new Set(["s", "t", "ve", "re", "ll", "d", "m"]);

function isConversationStopword(token: string): boolean {
  return isRetrievalStopword(token) || CLITIC_TOKENS.has(token);
}

const TOKEN_RE = /[\p{L}\p{N}]+/gu;

/**
 * Compact general-domain concept thesaurus for everyday conversation
 * (food, home, shopping, media, travel, family, time, money, health, work).
 * Entries are ordinary English words; the corpus vocabulary is never consulted.
 */
const CONCEPT_THESAURUS: ReadonlyArray<readonly [string, readonly string[]]> = [
  // Kitchen, cooking, meals and garden produce
  ["dinner", ["meal", "supper", "lunch", "dish", "recipe", "cook", "cooking", "food", "cuisine"]],
  ["serve", ["dish", "meal", "recipe", "prepare", "cook", "cooking", "food", "plate"]],
  ["ingredient", ["recipe", "cooking", "cook", "food", "herb", "herbs", "spice", "spices", "produce", "vegetable", "vegetables", "tomato", "tomatoes", "fruit", "sauce", "flour"]],
  ["homegrown", ["garden", "gardening", "fresh", "harvest", "harvested", "grown", "grow", "produce", "herb", "herbs", "vegetable", "vegetables", "tomato", "tomatoes", "plant", "plants"]],
  ["recipe", ["dish", "meal", "cook", "cooking", "ingredient", "ingredients", "food", "cuisine"]],
  ["cook", ["cooking", "recipe", "recipes", "meal", "dish", "bake", "baking", "kitchen"]],
  ["kitchen", ["cooking", "cook", "culinary", "recipe", "recipes", "food", "appliance", "cuisine", "clean", "cleaning", "mess", "tidy", "counter", "sink", "stove", "dish", "dishes"]],
  ["clean", ["tidy", "cleaning", "declutter", "organize", "wipe", "wash", "spotless", "mess", "messy", "dirty", "kitchen", "counter", "dishes"]],
  ["mess", ["messy", "clutter", "cluttered", "dirty", "disorganized", "clean", "tidy", "organize", "spotless"]],
  ["gadget", ["device", "appliance", "tool", "pot", "cooker", "fryer", "blender", "toaster", "kettle", "mixer", "oven", "machine"]],
  ["appliance", ["device", "gadget", "tool", "pot", "cooker", "fryer", "blender", "toaster", "kettle", "mixer", "oven", "machine"]],
  ["weekend", ["saturday", "sunday", "weeknights"]],
  // Phone / electronics / shopping
  ["accessory", ["case", "cover", "protector", "charger", "charging", "cable", "cord", "adapter", "stand", "holder", "mount", "dock", "bank", "earphone", "earphones", "headphone", "headphones", "speaker", "tripod", "grip", "wallet", "sleeve", "pouch", "battery"]],
  ["phone", ["smartphone", "mobile", "cellphone", "cell", "iphone", "handset", "device"]],
  ["useful", ["helpful", "handy", "practical", "functional", "convenient", "good", "worth"]],
  ["suggest", ["recommend", "recommendation", "advice", "idea", "option", "tip", "tip"]],
  ["buy", ["purchase", "purchased", "bought", "got", "gotten", "get", "acquired", "pay", "paid", "spend", "spent", "shop", "shopping", "order", "ordered", "invest"]],
  ["invest", ["buy", "bought", "purchase", "purchased", "acquire", "acquired", "spend", "spent", "own", "got", "new"]],
  ["price", ["cost", "costs", "pay", "paid", "charge", "fee", "dollar", "dollars", "expensive", "cheap", "budget", "amount"]],
  ["cheap", ["budget", "affordable", "inexpensive", "save", "saving", "cheaper", "discount"]],
  ["difference", ["compare", "compared", "versus", "gap", "between", "versus"]],
  // Media, subscriptions, hobbies, collections
  ["magazine", ["periodical", "publication", "journal", "issue", "issues", "newspaper", "newsletter", "weekly", "monthly"]],
  ["subscription", ["subscribe", "subscribed", "subscribing", "membership", "issue", "issues", "magazine", "publication", "periodical"]],
  ["newspaper", ["paper", "publication", "journal", "issue", "issues", "newsletter", "magazine"]],
  ["book", ["reading", "read", "novel", "author", "story", "library", "book", "books"]],
  ["read", ["reading", "book", "books", "novel", "story", "author"]],
  ["collection", ["collect", "collected", "collecting", "collector", "set", "album", "series", "collection"]],
  ["postcard", ["card", "cards", "postcard", "postcards", "mail", "stamp", "stamps"]],
  ["baseball", ["ball", "balls", "card", "cards", "autograph", "autographed", "signed", "memorabilia"]],
  ["football", ["ball", "balls", "card", "cards", "autograph", "autographed", "signed", "memorabilia"]],
  ["movie", ["film", "films", "cinema", "picture", "pictures", "video"]],
  ["film", ["movie", "movies", "cinema", "picture", "pictures", "video"]],
  ["paint", ["painting", "painter", "art", "arts", "class", "classes", "draw", "drawing", "canvas"]],
  ["guitar", ["instrument", "music", "music", "band", "play", "playing", "practice"]],
  ["music", ["song", "songs", "playlist", "album", "track", "tracks", "band", "concert"]],
  ["playlist", ["song", "songs", "tracks", "music", "album", "list"]],
  ["game", ["games", "hobby", "play", "playing", "sport", "sports", "board"]],
  // Time, age, family and people
  ["year", ["age", "ages", "aged", "birthday", "old", "older", "annual", "anniversary", "year"]],
  ["older", ["old", "age", "aged", "ages", "elder", "elderly", "senior", "birthday", "born", "year", "years"]],
  ["younger", ["young", "age", "aged", "ages", "youth", "birthday", "born", "year", "years"]],
  ["grandma", ["grandmother", "granny", "nana", "grandmothers"]],
  ["grandpa", ["grandfather", "granddad", "gramps", "grandfathers"]],
  ["grandparents", ["grandparent", "grandma", "grandpa", "grandmother", "grandfather", "grandparents"]],
  ["mother", ["mom", "mum", "mommy", "parent", "parents"]],
  ["father", ["dad", "daddy", "parent", "parents"]],
  ["sister", ["sibling", "siblings", "sis", "brother"]],
  ["brother", ["sibling", "siblings", "bro", "sister"]],
  ["family", ["relatives", "relative", "parents", "household", "kids", "children"]],
  ["birthday", ["born", "anniversary", "age", "aged", "celebration", "party"]],
  ["name", ["named", "called", "title", "nickname", "label"]],
  ["pet", ["animal", "cat", "dog", "kitten", "puppy", "hamster", "rabbit", "bird", "fish"]],
  ["hamster", ["cat", "dog", "pet", "animal", "rodent", "rabbit", "kitten", "puppy", "guinea", "bird", "fish"]],
  ["cat", ["kitten", "feline", "pet", "animal"]],
  ["dog", ["puppy", "canine", "pet", "animal"]],
  ["friend", ["friends", "buddy", "pal", "companion", "coworker", "coworkers"]],
  ["coworker", ["colleague", "colleagues", "workmate", "teammate", "teammates", "friend"]],
  ["boss", ["manager", "supervisor", "lead", "leader", "employer"]],
  ["team", ["group", "colleagues", "coworkers", "crew", "staff"]],
  // Money, charity, events and participation
  ["money", ["dollar", "dollars", "cash", "fund", "funds", "amount", "total", "sum", "finance", "finances", "pay", "paid", "earn", "earned", "raise", "raised"]],
  ["raise", ["raised", "fundraise", "fundraiser", "fundraising", "collect", "collected", "earn", "earned", "donation", "donations", "charity"]],
  ["charity", ["charitable", "fundraiser", "fundraising", "donation", "donations", "benefit", "nonprofit", "cause", "organization"]],
  ["event", ["events", "fundraiser", "activity", "gathering", "occasion", "function", "walk", "run", "auction", "concert", "marathon", "sale"]],
  ["participate", ["participated", "join", "joined", "attend", "attended", "involved", "volunteer", "volunteered", "part"]],
  ["total", ["sum", "altogether", "combined", "overall", "aggregate", "complete"]],
  ["save", ["saving", "savings", "discount", "cheaper", "budget", "affordable"]],
  ["spend", ["spent", "pay", "paid", "cost", "price", "buy", "bought", "purchase", "purchased"]],
  ["cost", ["price", "pay", "paid", "spend", "spent", "fee", "charge", "dollar", "dollars"]],
  // Travel, lodging, activities, work
  ["hotel", ["accommodation", "lodging", "stay", "staying", "inn", "resort", "room", "motel", "hostel"]],
  ["trip", ["travel", "journey", "vacation", "visit", "tour", "getaway"]],
  ["travel", ["trip", "journey", "vacation", "visit", "tour", "flight", "flying", "commute"]],
  ["flight", ["fly", "flying", "airline", "airport", "plane", "trip", "travel"]],
  ["train", ["rail", "railway", "subway", "metro", "transit", "commute"]],
  ["taxi", ["cab", "uber", "rideshare", "ride", "car"]],
  ["activity", ["activities", "hobby", "pastime", "game", "event", "things", "plan", "outing", "meditation", "relaxation", "relax", "reading", "exercise", "cooking", "music"]],
  ["evening", ["night", "nights", "dusk", "sunset", "nighttime", "weeknight", "sleep", "bed", "bedtime", "tonight", "unwind"]],
  ["cocktail", ["drink", "drinks", "beverage", "mocktail", "aperitif", "party", "gathering", "brunch", "dinner", "wine", "gin", "vodka", "rum", "tequila", "whiskey"]],
  ["publication", ["journal", "article", "articles", "paper", "papers", "magazine", "book", "conference", "newsletter", "issue", "blog", "periodical", "research"]],
  ["conference", ["event", "talk", "seminar", "workshop", "summit", "meeting", "symposium", "lecture", "panel", "convention"]],
  ["show", ["movie", "movies", "film", "films", "series", "tv", "television", "watch", "episode", "comedy", "drama", "program", "documentary", "special", "specials", "standup", "sitcom", "streaming"]],
  ["movie", ["show", "film", "films", "cinema", "picture", "pictures", "video", "series", "watch", "episode"]],
  ["watch", ["show", "movie", "film", "series", "tv", "television", "episode", "binge", "video", "netflix", "youtube", "stream", "streaming"]],
  ["tonight", ["evening", "night", "today", "tonight", "movie", "show", "dinner", "friday", "saturday", "sunday"]],
  ["find", ["discover", "explore", "browse", "source", "sources", "look", "looking"]],
  ["interesting", ["helpful", "useful", "engaging", "fascinating", "exciting", "curious", "enjoyable", "relevant"]],
  ["nostalgic", ["nostalgia", "memories", "remember", "past", "reunion", "sentimental", "throwback", "old"]],
  ["reunion", ["gathering", "classmates", "alumni", "school", "meet", "event", "party", "high school"]],
  ["apartment", ["home", "house", "flat", "place", "relocation", "move", "moved"]],
  ["baby", ["babies", "infant", "newborn", "child", "children", "born", "birth"]],
  ["parent", ["mother", "father", "mom", "dad", "baby", "child", "children"]],
  ["graduate", ["graduated", "graduation", "degree", "school", "college", "university"]],
  ["college", ["university", "school", "degree", "campus", "undergraduate"]],
  ["seed", ["seeds", "plant", "plants", "garden", "growth", "sprout", "tomato", "tomatoes", "flower"]],
  ["festival", ["event", "celebration", "holiday", "fair", "parade", "gathering"]],
  ["parade", ["festival", "march", "procession", "event", "celebration"]],
  ["marinate", ["marinade", "marinated", "soak", "soaked", "sauce", "ribs", "meat"]],
  ["mass", ["church", "service", "cathedral", "chapel", "worship"]],
  ["church", ["mass", "service", "cathedral", "chapel", "worship"]],
  ["anxious", ["worried", "nervous", "uneasy", "concern", "concerned", "anxiety"]],
  ["helpful", ["useful", "handy", "practical", "advice", "tip", "tips"]],
  ["tip", ["advice", "suggestion", "recommendation", "hint"]],
  ["commute", ["commuting", "travel", "journey", "drive", "driving", "ride", "transit", "work"]],
  ["work", ["job", "office", "workplace", "career", "commute"]],
  ["job", ["work", "role", "position", "career", "occupation"]],
  ["app", ["application", "program", "software"]],
  ["star", ["stars", "point", "points", "reward", "rewards", "level"]],
  ["reward", ["rewards", "point", "points", "star", "stars", "loyalty"]],
  ["suburb", ["neighborhood", "town", "city", "area", "community"]],
  ["live", ["lives", "living", "reside", "resides", "moved", "city", "town"]],
  ["move", ["moved", "moving", "relocate", "relocated", "relocation", "new"]],
  // Health, body, habits
  ["health", ["healthy", "wellness", "medical", "doctor", "fitness"]],
  ["doctor", ["physician", "clinic", "medical", "appointment", "vet"]],
  ["vet", ["veterinarian", "clinic", "animal", "pet"]],
  ["sleep", ["rest", "night", "bed", "nap", "insomnia"]],
  ["exercise", ["workout", "fitness", "gym", "training", "run", "running"]],
  ["diet", ["food", "meal", "eating", "nutrition", "healthy"]],
  // General preference / comparison cues
  ["prefer", ["preference", "preferred", "like", "liked", "love", "loved", "favorite", "favourite", "enjoy", "enjoyed", "want"]],
  ["like", ["love", "prefer", "favorite", "favourite", "enjoy", "fond", "want"]],
  ["love", ["like", "adore", "prefer", "favorite", "favourite", "enjoy"]],
  ["want", ["need", "wish", "would like", "prefer", "looking", "looking for"]],
  ["need", ["want", "require", "must", "looking", "looking for"]],
  ["change", ["changed", "update", "updated", "switch", "switched", "different"]],
  ["update", ["updated", "change", "changed", "latest", "new"]],
  ["recent", ["recently", "latest", "new", "newest", "current"]],
  ["current", ["currently", "now", "present", "presently", "latest", "recent", "today", "still"]],
  ["currently", ["current", "now", "present", "presently", "latest", "recent", "today", "still"]],
  // Everyday life domains (work, hobbies, travel, home, health, media)
  ["project", ["projects", "task", "tasks", "assignment", "assignments", "initiative", "initiatives", "deliverable", "deliverables", "work", "plan", "plans"]],
  ["lead", ["led", "manage", "managed", "managing", "run", "ran", "head", "headed", "supervise", "supervised", "leader", "manager"]],
  ["kit", ["kits", "model", "models", "miniature", "miniatures", "figure", "figures", "figurine", "figurines", "hobby", "build", "built", "assemble", "assembled"]],
  ["camp", ["camping", "camped", "campsite", "tent", "tents", "outdoors", "outdoor", "hike", "hiking", "trail", "trails", "rv", "cabin"]],
  ["bike", ["bicycle", "bicycles", "cycling", "cycle", "ride", "rides", "riding", "biking", "helmet", "helmet", "bicycle"]],
  ["airline", ["airlines", "flight", "flights", "fly", "flew", "flying", "airport", "plane", "planes", "aircraft", "terminal"]],
  ["museum", ["museums", "gallery", "galleries", "exhibit", "exhibits", "exhibition", "exhibitions", "art", "history", "collection", "tour"]],
  ["concert", ["concerts", "music", "musical", "live", "band", "bands", "festival", "festivals", "gig", "show", "shows", "performance", "venue"]],
  ["sport", ["sports", "game", "games", "match", "matches", "tournament", "tournaments", "race", "races", "event", "events", "played", "play", "watched", "watch"]],
  ["wedding", ["weddings", "married", "marriage", "bride", "groom", "reception", "ceremony", "celebration", "couple", "couples"]],
  ["attend", ["attended", "attending", "attends", "went", "go", "going", "visited", "visit", "participated", "joined", "showed", "present", "took"]],
  ["doctor", ["doctors", "physician", "physicians", "clinic", "clinics", "medical", "appointment", "appointments", "specialist", "dentist", "hospital", "checkup", "visit", "visited", "see", "saw", "went"]],
  ["visit", ["visited", "visiting", "visits", "see", "saw", "seen", "went", "go", "appointment", "appointments", "checkup", "clinic", "doctor", "doctors", "tour", "stay"]],
  ["festival", ["festivals", "event", "events", "celebration", "holiday", "fair", "parade", "gathering", "concert", "concerts", "film", "movie", "music", "art", "screening", "premiere", "showcase", "exhibition"]],
  ["listen", ["listening", "listened", "audiobook", "audiobooks", "podcast", "podcasts", "music", "hear", "heard", "audio"]],
  ["bake", ["baking", "baked", "oven", "cake", "cakes", "cookies", "bread", "dessert", "desserts", "recipe", "recipes", "cook", "cooking"]],
  ["furniture", ["chair", "chairs", "table", "tables", "desk", "sofa", "couch", "shelf", "shelves", "cabinet", "dresser", "bed", "lamp", "assemble", "assembled", "fix", "fixed", "repair", "repaired", "sold", "sell"]],
  ["plant", ["garden", "gardening", "seeds", "seed", "flower", "flowers", "herb", "herbs", "plants", "tomato", "tomatoes", "soil", "pot", "pots", "weed", "weeds"]],
  ["garden", ["gardening", "plant", "plants", "seed", "seeds", "flower", "flowers", "soil", "weed", "weeds", "lawn", "yard", "outdoor", "herbs", "vegetables", "tomato", "tomatoes"]],
  ["baby", ["babies", "infant", "infants", "newborn", "child", "children", "born", "birth", "parent", "parents", "pregnancy"]],
  ["parent", ["mother", "father", "mom", "dad", "baby", "babies", "child", "children"]],
  ["graduate", ["graduated", "graduation", "degree", "school", "college", "university", "undergraduate", "bachelor", "master", "masters"]],
  ["degree", ["graduated", "graduation", "school", "college", "university", "major", "bachelor", "master", "undergraduate"]],
  ["thesis", ["dissertation", "paper", "research", "master", "degree", "submission", "submit", "submitted", "defense"]],
  ["house", ["home", "apartment", "flat", "condo", "property", "sale", "buy", "bought", "purchase", "purchased", "mortgage", "preapproval", "pre-approval", "price", "cost"]],
  ["car", ["vehicle", "automobile", "sedan", "suv", "truck", "drive", "driving", "mileage", "mpg", "fuel", "gas", "engine", "tire", "tires", "oil"]],
  ["computer", ["laptop", "desktop", "pc", "macbook", "tablet", "device", "screen", "keyboard", "monitor"]],
  ["game", ["games", "gaming", "play", "played", "playing", "video", "board", "console", "steam", "xbox", "playstation"]],
  ["camera", ["photography", "photo", "photos", "picture", "pictures", "lens", "lenses", "film", "vintage", "shoot", "shooting"]],
  ["craft", ["crafts", "diy", "project", "projects", "make", "making", "hobby", "handmade"]],
  ["gift", ["gifts", "present", "presents", "birthday", "holiday", "surprise", "wrap", "wrapped", "give", "gave"]],
  ["party", ["gathering", "celebration", "event", "host", "hosting", "guests", "friends", "family", "dinner", "theme"]],
  ["restaurant", ["food", "dining", "eat", "eating", "dinner", "lunch", "meal", "cuisine", "cafe", "bistro", "dish"]],
  ["coffee", ["espresso", "latte", "cafe", "drink", "cup", "mug", "brewer", "starbucks", "tea"]],
  ["clothes", ["clothing", "outfit", "outfits", "shirt", "pants", "dress", "shoes", "boots", "jacket", "wear", "wearing", "wardrobe"]],
  ["shoe", ["shoes", "boots", "sneakers", "footwear", "pair", "wear", "wearing", "fit"]],
  ["expense", ["expenses", "cost", "costs", "spending", "spent", "paid", "bill", "bills", "fee", "fees", "price"]],
  ["budget", ["cheap", "affordable", "inexpensive", "save", "saving", "cost", "price", "limit"]],
  ["volunteer", ["volunteered", "charity", "donate", "donated", "donation", "help", "helping", "community", "service"]],
  ["donate", ["donated", "donation", "donations", "charity", "give", "gave", "contribute", "contribution", "fundraiser"]],
  ["music", ["song", "songs", "playlist", "album", "track", "tracks", "band", "concert", "listen", "listening"]],
  ["show", ["series", "tv", "television", "episode", "episodes", "comedy", "drama", "program", "documentary", "watch", "movie", "movies"]],
  ["university", ["college", "school", "campus", "degree", "class", "course", "major"]],
  ["class", ["course", "lesson", "workshop", "training", "seminar", "classes", "study", "studying"]],
  ["workshop", ["class", "course", "training", "seminar", "session", "lesson"]],
  ["week", ["weekly", "weekend", "weeks", "days", "day", "month", "months"]],
  ["month", ["monthly", "months", "year", "years", "week", "weeks"]],
  ["anniversary", ["birthday", "celebration", "milestone", "wedding", "party"]],
  ["relocat", ["relocate", "relocated", "relocation", "move", "moved", "moving", "apartment", "house", "home", "city", "town"]],
  ["marinate", ["marinated", "marinade", "soak", "soaked", "sauce", "ribs", "meat", "beef", "chicken"]],
  ["sleep", ["rest", "rested", "night", "bed", "bedtime", "nap", "insomnia", "tired", "wake", "woke"]],
  ["healthy", ["health", "wellness", "fitness", "fit", "nutrition", "medical", "doctor"]],
  ["clean", ["tidy", "cleaning", "declutter", "organize", "organized", "wipe", "wash", "spotless", "mess", "messy", "dirty"]],
  ["publication", ["publications", "journal", "article", "articles", "paper", "papers", "research", "study", "studies", "magazine", "book", "conference", "conferences", "newsletter", "issue", "issues", "blog"]],
  ["conference", ["conferences", "event", "events", "talk", "seminar", "workshop", "summit", "meeting", "symposium", "lecture", "panel", "convention", "research", "paper", "papers", "article", "articles", "journal"]],
  ["nostalgic", ["nostalgia", "memories", "remember", "past", "reunion", "sentimental", "throwback", "old"]],
  ["reunion", ["gathering", "classmates", "alumni", "school", "meet", "event", "party", "highschool"]],
  ["commute", ["commuting", "commuted", "travel", "journey", "drive", "driving", "ride", "transit", "work", "office"]],
  ["office", ["work", "workplace", "job", "building", "desk", "cubicle", "company"]],
  ["sell", ["sold", "selling", "sells", "sale", "sales", "profit", "revenue", "income", "earn", "earned", "make", "made"]],
  ["egg", ["eggs", "chicken", "chickens", "hen", "hens", "poultry", "dozen", "dozens", "farm", "produce", "laying"]],
  ["profit", ["make", "made", "earn", "earned", "income", "revenue", "return", "returns", "gain", "gains", "money"]],
  ["farm", ["farming", "farmer", "chicken", "chickens", "goat", "goats", "coop", "eggs", "crops", "garden", "barn"]],
  // General everyday domains (devices, measurement, hobbies, events, media)
  ["device", ["gadget", "appliance", "machine", "tool", "instrument", "system", "monitor", "tracker", "wearable", "smartwatch", "fitbit", "aid", "aids", "nebulizer", "scale", "thermometer", "meter", "pump", "inhaler", "headphones", "earphones", "phone", "laptop", "tablet", "computer", "camera"]],
  ["health", ["treatment", "treatments", "medicine", "medication", "medical", "wellness", "therapy", "symptom", "symptoms", "pain", "blood", "pressure", "sugar", "diet", "exercise", "sleep", "hearing", "congestion", "sinus", "fitness"]],
  ["appliance", ["smoker", "grill", "microwave", "fridge", "refrigerator", "freezer", "dishwasher", "washer", "dryer", "vacuum", "coffee", "coffee maker", "espresso", "mixer", "stand mixer", "blender", "toaster", "oven", "stove", "kettle", "air fryer", "cooker", "fryer", "processor", "machine"]],
  ["kitchen", ["faucet", "sink", "cabinet", "counter", "countertop", "fridge", "refrigerator", "appliance", "smoker", "grill", "oven", "stove", "microwave", "toaster", "blender", "kettle", "mixer", "dishwasher", "cookware", "pot", "pan", "utensil", "utensils", "dishes"]],
  ["instrument", ["guitar", "piano", "drum", "drums", "violin", "bass", "keyboard", "ukulele", "cello", "flute", "trumpet", "clarinet", "saxophone", "banjo", "harmonica", "musical", "music", "equipment"]],
  ["sibling", ["brother", "brothers", "sister", "sisters", "siblings", "sibling"]],
  ["feed", ["grain", "grains", "scratch", "pellet", "pellets", "hay", "fodder", "chicken", "chickens", "corn", "oats", "food", "meal", "seed", "seeds"]],
  ["weight", ["pound", "pounds", "lb", "lbs", "ounce", "ounces", "gram", "grams", "kilogram", "kilograms", "kg", "ton", "tons", "weigh", "weighed"]],
  ["model", ["kit", "kits", "tank", "tanks", "diorama", "miniature", "miniatures", "scale", "figure", "figures", "aircraft", "plane", "ship", "train", "assemble"]],
  ["education", ["school", "college", "university", "degree", "bachelor", "bachelors", "master", "masters", "class", "classes", "course", "courses", "study", "studying", "student", "formal", "academic", "graduate", "graduated", "diploma", "major", "minor"]],
  ["school", ["college", "university", "campus", "academy", "institute", "degree", "education", "classes", "courses", "study"]],
  ["bachelor", ["bachelors", "degree", "undergraduate", "college", "university", "major", "graduated"]],
  ["formal", ["education", "school", "college", "university", "academic", "degree", "structured"]],
  ["complete", ["completed", "completion", "finished", "finish", "earned", "earn", "graduated", "degree"]],
  ["associate", ["associates", "degree", "college", "university", "undergraduate"]],
  ["drive", ["driving", "drove", "driven", "drive", "road", "road trip", "car", "commute", "travel", "ride"]],
  ["sport", ["swim", "swimming", "swam", "cycling", "bike", "biking", "bicycle", "run", "running", "ran", "race", "races", "triathlon", "marathon", "5k", "10k", "football", "basketball", "baseball", "soccer", "tennis", "golf", "hockey", "volleyball", "championship", "tournament", "game", "games", "match", "matches", "compete", "competed", "competitively"]],
  ["book", ["finished", "finish", "started", "starting", "author", "title", "novel", "pages", "chapter", "chapters", "audiobook", "ebook", "reading", "listening"]],
  ["charity", ["volunteer", "volunteered", "volunteering", "fund", "funds", "fundraising", "fundraiser", "gala", "walk", "run", "race", "event", "events", "awareness", "donation", "donations", "cause", "nonprofit", "organization", "benefit", "raise", "raised", "cure", "conservation"]],
  ["social", ["social", "media", "platform", "platforms", "network", "networks", "facebook", "instagram", "twitter", "tiktok", "linkedin", "youtube", "snapchat", "follower", "followers", "post", "posts", "posted", "posting", "shared", "share", "hashtag", "hashtags", "engagement", "likes", "content"]],
  ["streaming", ["stream", "streams", "streamed", "service", "services", "platform", "netflix", "hulu", "disney", "disneyplus", "spotify", "youtube", "prime", "hbo", "peacock", "subscription", "subscriptions", "watch", "watching", "documentary", "series", "show", "shows"]],
  ["delivery", ["delivered", "takeout", "takeaway", "uber", "doordash", "grubhub", "postmates", "instacart", "courier", "shipped", "order", "ordered", "restaurant", "restaurants"]],
  ["business", ["business", "company", "career", "client", "clients", "contract", "contracts", "freelance", "milestone", "milestones", "signed", "sign", "launch", "launched", "startup", "entrepreneur", "revenue", "profit", "sales", "marketing", "role", "position", "experience", "job", "work", "working", "employed", "employment"]],
  ["group", ["club", "clubs", "membership", "member", "members", "join", "joined", "joining", "organization", "community", "team", "chapter"]],
  ["role", ["position", "job", "title", "career", "experience", "responsibilities", "current", "working", "work"]],
  ["appointment", ["doctor", "dentist", "clinic", "checkup", "scheduled", "schedule", "visit", "see", "booking", "booked"]],
  ["bed", ["bedroom", "sleep", "sleeping", "slept", "bedtime", "night", "nap", "rest"]],
  ["wedding", ["bride", "bridesmaid", "bridesmaids", "groom", "engaged", "engagement", "married", "marriage", "aisle", "ceremony", "venue", "reception", "anniversary", "celebrate", "celebration"]],
  ["relative", ["relative", "relatives", "family", "cousin", "cousins", "aunt", "uncle", "niece", "nephew", "sibling", "siblings", "parent", "parents", "grandmother", "grandfather", "inlaw"]],
  ["event", ["museum", "museums", "gallery", "galleries", "tour", "toured", "visit", "visited", "attended", "festival", "concert", "concerts", "wedding", "gala", "ceremony", "performance", "show", "shows", "game", "match", "championship", "triathlon", "marathon", "race", "walk", "run", "tournament", "exhibition", "fair", "convention", "seminar", "workshop", "meeting", "party", "celebration"]],
  ["food", ["meal", "meals", "recipe", "recipes", "dish", "dishes", "cuisine", "eat", "eating", "dinner", "lunch", "breakfast", "snack", "snacks", "grocery", "groceries", "cook", "cooking", "bake", "baking", "restaurant", "restaurants"]],
  ["item", ["items", "thing", "things", "object", "objects", "product", "products", "piece", "pieces", "furniture", "appliance", "fixture", "fixtures", "gadget", "device", "accessory", "accessories", "possession", "possessions", "belongings"]],
  ["furniture", ["mattress", "coffee table", "table", "tables", "chair", "chairs", "sofa", "couch", "desk", "shelf", "shelves", "cabinet", "dresser", "bed", "lamp", "rug", "pillow", "pillows", "blanket", "curtain", "curtains", "bench", "stool", "bookcase", "wardrobe", "drawer", "drawers", "ordered"]],
  ["rare", ["rarities", "figurine", "figurines", "collectible", "collectibles", "antique", "antiques", "vintage", "limited", "unique", "special", "collect", "collection", "edition"]],
  ["property", ["properties", "house", "home", "townhouse", "condo", "apartment", "real estate", "neighborhood", "listing", "listings", "offer", "viewing", "viewed", "toured", "mortgage"]],
  ["trip", ["road trip", "vacation", "journey", "travel", "camping", "camp", "hike", "hiking", "backpack", "backpacking", "flight", "flew", "destination", "destinations", "itinerary", "tour", "visits"]],
  ["airline", ["airlines", "flight", "flights", "flew", "fly", "flying", "plane", "airport", "jetblue", "delta", "united", "southwest", "redeye", "red-eye", "travel", "trip"]],
  ["museum", ["museums", "gallery", "galleries", "art", "exhibit", "exhibits", "exhibition", "exhibitions", "tour", "toured", "visit", "visited", "saw", "seen", "history", "ancient"]],
  ["coffee", ["coffee maker", "espresso", "latte", "cafe", "brewer", "machine", "drip", "pod", "pods", "mug"]],
  ["mixer", ["stand mixer", "blender", "kitchen", "appliance", "mixing", "bake", "baking"]],
  ["concert", ["concerts", "music", "musical", "band", "bands", "singer", "artist", "artists", "live", "show", "shows", "gig", "festival", "festivals", "performance", "performances", "venue", "venues", "album", "albums", "tour", "tickets", "merchandise"]],
  ["festival", ["festivals", "event", "events", "celebration", "holiday", "fair", "parade", "gathering", "concert", "concerts", "film", "movie", "music", "art", "screening", "premiere", "showcase", "exhibition"]],
  ["replace", ["replaced", "replacing", "fix", "fixed", "repair", "repaired", "swap", "swapped", "changed", "change"]],
  ["fix", ["fixed", "fixing", "repair", "repaired", "replace", "replaced", "mend", "mended"]],
  ["art", ["arts", "artistic", "artist", "museum", "gallery", "painting", "paintings", "sculpture", "exhibit", "exhibition", "tour", "history", "culture", "cultural"]],
  ["media", ["social", "platform", "platforms", "network", "networks", "facebook", "instagram", "twitter", "tiktok", "linkedin", "youtube", "follower", "followers", "post", "posts", "posted", "hashtag", "engagement", "content"]],
  ["platform", ["social", "media", "network", "service", "services", "app", "channel", "site", "website"]],
  ["follower", ["followers", "following", "audience", "subscribers", "engagement", "posts", "social", "media"]],
  ["post", ["posts", "posted", "posting", "shared", "share", "update", "updates", "status", "photo", "photos", "picture", "pictures", "hashtag", "hashtags"]],
  ["member", ["members", "friends", "family", "relative", "relatives", "group", "club", "organization"]],
  ["born", ["birth", "baby", "babies", "child", "children", "cousin", "niece", "nephew", "son", "daughter"]],
  ["join", ["joined", "joining", "member", "membership", "group", "club", "organization", "team"]],
  ["record", ["records", "vinyl", "album", "albums", "music", "collection", "collectibles"]],
  ["research", ["study", "studies", "project", "projects", "poster", "presented", "paper", "thesis", "experiment"]],
  ["tuneup", ["tune-up", "tune", "repair", "service", "maintenance", "bike", "bicycle"]],
  ["project", ["projects", "research", "poster", "presentation", "thesis", "study", "analysis", "assignment", "course", "class", "work", "led", "lead", "manage", "managed", "team"]],
  ["item", ["record", "records", "vinyl", "figurine", "figurines", "collectible", "collectibles", "antique", "antiques", "trinket", "trinkets", "mattress", "faucet", "appliance", "device", "gadget", "object", "objects", "thing", "things"]],
  ["music", ["instrument", "instruments", "guitar", "piano", "drums", "drum", "violin", "bass", "keyboard", "band", "bands", "album", "albums", "concert", "concerts"]],
  ["service", ["services", "streaming", "stream", "platform", "app", "subscription", "delivery", "provider", "netflix", "hulu", "disney", "spotify", "youtube", "uber", "doordash", "grubhub"]],
  ["activity", ["activities", "shared", "share", "posted", "post", "posting", "hashtag", "hashtags", "update", "status", "photo", "photos", "story", "engagement", "social", "media", "event", "outing", "pastime", "hobby"]],
  ["participate", ["participated", "participating", "completed", "finished", "competed", "raced", "walked", "shared", "attended", "took part", "part", "joined", "joined in"]],
  ["attend", ["got back", "saw", "watched", "been to", "went to", "visited", "attended", "participated", "joined", "showed", "present"]],
  ["invest", ["investment", "invested", "investing", "bought", "buy", "purchased", "purchase", "spent", "paid", "acquired", "got", "entry", "entered", "competition"]],
  ["competition", ["competitions", "contest", "contests", "tournament", "tournaments", "event", "events", "enter", "entered", "entering", "category", "prize"]],
  ["milestone", ["milestones", "business", "signed", "contract", "contracts", "client", "clients", "launch", "launched", "website", "startup", "company", "career", "achievement", "accomplishment"]],
  ["ride", ["rode", "riding", "rides", "rollercoaster", "rollercoasters", "coaster", "coasters", "attraction", "attractions", "themepark", "theme park", "disney", "disneyland", "mountain"]],
  ["citrus", ["citruses", "lemon", "lemons", "lime", "limes", "orange", "oranges", "grapefruit", "tangerine", "zest", "juice", "fruit", "fruits"]],
];

function tokenize(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(TOKEN_RE) ?? [];
}

/** Surface forms a document might use for one related word (raw, not stem). */
function wordForms(word: string): string[] {
  const variants = new Set<string>([word]);
  if (word.endsWith("y") && word.length > 2) variants.add(`${word.slice(0, -1)}ies`);
  else variants.add(`${word}s`);
  variants.add(`${word}es`);
  variants.add(`${word}ed`);
  variants.add(`${word}d`);
  variants.add(`${word}ing`);
  if (word.endsWith("e")) variants.add(`${word.slice(0, -1)}ing`);
  return [...variants];
}

const THESAURUS_RAW = new Map<string, readonly string[][]>();
const THESAURUS = new Map<string, readonly string[]>();
for (const [term, related] of CONCEPT_THESAURUS) {
  const groups: string[][] = [];
  const rawWords: string[] = [];
  const seenWords = new Set<string>();
  for (const phrase of related) {
    for (const word of tokenize(phrase)) {
      if (seenWords.has(word)) continue;
      seenWords.add(word);
      rawWords.push(word);
      groups.push(wordForms(word));
    }
  }
  // Register every common inflectional stem of the key so a plural query word
  // ("conferences" -> "conferenc") reaches the same concept as its lemma
  // ("conference" -> "confer").
  const keyStems = new Set<string>();
  for (const form of wordForms(term)) {
    keyStems.add(retrievalStem(form));
    for (const word of tokenize(form)) keyStems.add(retrievalStem(word));
  }
  for (const stem of keyStems) {
    if (stem.length === 0) continue;
    const priorGroups = THESAURUS_RAW.get(stem);
    if (priorGroups === undefined) {
      THESAURUS_RAW.set(stem, groups);
      THESAURUS.set(stem, rawWords);
    } else {
      const mergedGroups = [
        ...priorGroups,
        ...groups.filter(
          (group) =>
            !priorGroups.some(
              (prior) =>
                prior.length === group.length &&
                prior.every((word, index) => word === group[index]),
            ),
        ),
      ];
      const priorWords = THESAURUS.get(stem) ?? [];
      THESAURUS_RAW.set(stem, mergedGroups);
      THESAURUS.set(stem, [
        ...priorWords,
        ...rawWords.filter((word) => !priorWords.includes(word)),
      ]);
    }
  }
}

/** True when `query` looks like a personal conversational question. */
export interface ConversationFormStats {
  /** Number of visible documents containing each raw token. */
  formDf: ReadonlyMap<string, number>;
  totalDocs: number;
}
export interface ConversationRecallOptions {
  /** Optional scope-level token document frequency for expansion rarity. */
  formStats?: ConversationFormStats;
}
/** Raw-token document frequencies for a bounded set of visible texts. */
export function conversationFormStats(texts: readonly string[]): ConversationFormStats {
  const formDf = new Map<string, number>();
  let totalDocs = 0;
  for (const text of texts) {
    if (typeof text !== "string" || text.length === 0) continue;
    totalDocs += 1;
    const seen = new Set<string>();
    for (const token of tokenize(text)) {
      if (seen.has(token)) continue;
      seen.add(token);
      formDf.set(token, (formDf.get(token) ?? 0) + 1);
    }
  }
  return { formDf, totalDocs };
}
/**
 * Share of words in the user's turns that are first-person expressions.
 * Personal conversational memory favors the speaker's own factual turns over
 * generic role-play or assistant-only transcripts; bounded in [0, 1].
 */
const PERSONAL_PRIOR_CACHE_LIMIT = 2048;
const personalPriorCache = new Map<string, number>();

export function conversationPersonalPrior(text: string): number {
  const cachedPrior = personalPriorCache.get(text);
  if (cachedPrior !== undefined) return cachedPrior;
  const turns = parseConversationTurns(text);
  if (turns.length < 2) return 0;
  let userText = "";
  for (const turn of turns) {
    if (turn.role === "user") userText += ` ${turn.content}`;
  }
  if (userText.length === 0) return 0;
  const words = (userText.match(/[\p{L}\p{N}]+/gu) ?? []).length;
  if (words === 0) return 0;
  const firstPersonMatches =
    userText.match(/\b(?:i|i'm|i've|i'd|i'll|my|me|mine|we|our|us)\b/giu) ?? [];
  const prior = Math.min(1, firstPersonMatches.length / words);
  if (personalPriorCache.size >= PERSONAL_PRIOR_CACHE_LIMIT) {
    const oldest = personalPriorCache.keys().next().value;
    if (oldest !== undefined) personalPriorCache.delete(oldest);
  }
  personalPriorCache.set(text, prior);
  return prior;
}

export function isConversationalMemoryQuery(query: string): boolean {
  const raw = String(query ?? "").trim();
  if (raw.length === 0) return false;
  if (/\?/u.test(raw)) {
    if (isFirstPersonPersonal(raw)) return true;
    if (/\b(?:you|your|yours|remind me)\b/iu.test(raw)) return true;
  }
  return false;
}

/**
 * Thesaurus expansion tokens for a conversational query (exact primary query
 * tokens excluded). Used as a supporting lexical retrieval leg only.
 */
export function conversationExpansionTokens(query: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const primary = new Set(tokenize(query).filter((token) => !isConversationStopword(token)));
  for (const token of primary) {
    const related = THESAURUS.get(retrievalStem(token));
    if (related === undefined) continue;
    for (const word of related) {
      const stem = retrievalStem(word);
      if (primary.has(word) || primary.has(stem) || seen.has(stem)) continue;
      seen.add(stem);
      out.push(word);
      if (out.length >= 64) return out;
    }
  }
  return out;
}

/**
 * Structural evidence-gap check for conversational transcripts: when a
 * fact-shaped question ("What did ...", "At which ...") has a topical query
 * facet absent from every packed user turn even after thesaurus expansion, or
 * a "Which ..." question names a proper entity absent from those turns, the
 * window is a topical near-miss rather than grounded personal evidence.
 * Non-transcript documents return false (no user turns to inspect).
 */
export function conversationEvidenceGap(
  query: string,
  contents: readonly string[],
): boolean {
  const userParts: string[] = [];
  for (const content of contents) {
    for (const turn of parseConversationTurns(String(content ?? ""))) {
      if (turn.role === "user" && turn.content.trim().length > 0) {
        userParts.push(turn.content);
      }
    }
  }
  if (userParts.length === 0) return false;
  const userText = userParts.join("\n").toLowerCase();
  const userStems = new Set<string>();
  for (const token of tokenize(userText)) userStems.add(retrievalStem(token));
  const present = (facet: string): boolean => {
    if (userStems.has(facet) || userText.includes(facet)) return true;
    return conversationExpansionTokens(facet).some((expanded) => {
      const stem = retrievalStem(expanded);
      return (
        userStems.has(stem) ||
        userText.includes(expanded) ||
        userText.includes(stem)
      );
    });
  };
  const temporalQualifiers = new Set([
    "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
    "january", "february", "march", "april", "may", "june", "july", "august",
    "september", "october", "november", "december",
  ]);
  const missingFacet = extractQueryFacets(query).some(
    (facet) => !temporalQualifiers.has(facet) && !present(facet),
  );
  const trimmed = String(query ?? "").trim();
  if (/^(?:what\s+did|at\s+which)\b/iu.test(trimmed)) return missingFacet;
  if (/^which\b/iu.test(trimmed)) {
    const tokens = trimmed.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];
    const proper = tokens.filter(
      (token, index) => index > 0 && /^\p{Lu}/u.test(token) && token !== "I",
    );
    return proper.some((token) => {
      const escaped = token.toLowerCase().replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      return !new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u").test(userText);
    });
  }
  return false;
}

const TURN_MARKER_RE = /\b(?:user|human|assistant|ai|bot|system|speaker\s*\d+)\s*:/iu;
const ROLE_WORD_RE = /\b(user|human|assistant|ai|bot|system)\b/iu;

function roleFromMarker(marker: string): ConversationRole {
  const word = (ROLE_WORD_RE.exec(marker)?.[1] ?? "").toLowerCase();
  return word === "user" || word === "human" ? "user" : "assistant";
}

/** Parse `User:` / `Assistant:` / `[user]` / `Human:` lines into ordered turns. */
const TURN_PARSE_CACHE_LIMIT = 1024;
const turnParseCache = new Map<string, ConversationTurn[]>();

export function parseConversationTurns(text: string): ConversationTurn[] {
  const cached = turnParseCache.get(text);
  if (cached !== undefined) return cached;
  const turns: ConversationTurn[] = [];
  const lines = text.split(/\r?\n/u);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    // The first line of a session log often carries a title/date prefix
    // ("Session 2024-01-15. User: ..."), so search a bounded prefix for the
    // first role marker rather than requiring it at column zero.
    const headLimit = Math.min(trimmed.length, 140);
    const match = TURN_MARKER_RE.exec(trimmed.slice(0, headLimit));
    if (match !== null) {
      const contentStart = match.index + match[0].length;
      const content = trimmed.slice(contentStart).trim();
      const role = roleFromMarker(match[0]);
      if (content.length > 0) turns.push({ role, content });
      else turns.push({ role, content: "" });
      continue;
    }
    const last = turns[turns.length - 1];
    if (last !== undefined) last.content = `${last.content} ${trimmed}`.trim();
  }
  // A bracketed style like `[user] text` has no colon; handle the compact form.
  if (turns.length === 0) {
    const bracketRe = /\[(user|human|assistant|ai|bot)\]\s*/giu;
    const markers: Array<{ role: ConversationRole; start: number; end: number }> = [];
    let match: RegExpExecArray | null;
    while ((match = bracketRe.exec(text)) !== null) {
      const role = roleFromMarker(match[1] ?? "");
      markers.push({ role, start: match.index, end: match.index + match[0].length });
    }
    if (markers.length >= 2) {
      for (let index = 0; index < markers.length; index += 1) {
        const marker = markers[index];
        const next = markers[index + 1];
        if (marker === undefined) continue;
        const content = text.slice(marker.end, next?.start ?? text.length).trim();
        if (content.length > 0) turns.push({ role: marker.role, content });
      }
    }
  }
  if (turnParseCache.size >= TURN_PARSE_CACHE_LIMIT) {
    const oldest = turnParseCache.keys().next().value;
    if (oldest !== undefined) turnParseCache.delete(oldest);
  }
  turnParseCache.set(text, turns);
  return turns;
}

/** True when the text has at least two dialogue turns. */
export function isConversationalTranscript(text: string): boolean {
  if (text.length === 0) return false;
  return parseConversationTurns(text).length >= 2;
}

interface QueryConcept {
  stem: string;
  expansions: readonly string[][];
  weight: number;
}

function isSingleEditApart(left: string, right: string): boolean {
  if (left === right) return true;
  if (Math.abs(left.length - right.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (left.length === right.length) {
      i += 1;
      j += 1;
    } else if (left.length > right.length) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return edits + (left.length - i) + (right.length - j) <= 1;
}

function typoRepairThesaurusKey(
  token: string,
): readonly string[][] | undefined {
  for (const [key, groups] of THESAURUS_RAW) {
    if (key.length < 4 || key[0] !== token[0]) continue;
    if (isSingleEditApart(token, key)) return groups;
  }
  return undefined;
}

const QUERY_CONCEPT_CACHE_LIMIT = 1024;
const queryConceptsCache = new Map<string, QueryConcept[]>();

function buildQueryConcepts(query: string): QueryConcept[] {
  const cachedConcepts = queryConceptsCache.get(query);
  if (cachedConcepts !== undefined) return cachedConcepts;
  const rawTokens = tokenize(query);
  const focusStems = new Set<string>();
  for (let index = 0; index < rawTokens.length; index += 1) {
    const token = rawTokens[index];
    if (token !== "many" && token !== "much") continue;
    if (index > 0 && rawTokens[index - 1] !== "how") continue;
    for (let cursor = index + 1; cursor < rawTokens.length; cursor += 1) {
      const next = rawTokens[cursor] as string;
      if (isConversationStopword(next) || FOCUS_SKIP_WORDS.has(next)) continue;
      focusStems.add(retrievalStem(next));
      break;
    }
  }
  const structural = classifyConversationalCoverageNeed(query) !== "single_fact";
  const facets = structural ? extractQueryFacets(query) : [];
  const facetSet = facets.length > 0 ? new Set(facets) : undefined;
  const seen = new Set<string>();
  const concepts: QueryConcept[] = [];
  for (const token of rawTokens) {
    if (isConversationStopword(token)) continue;
    const stem = retrievalStem(token);
    if (seen.has(stem)) continue;
    if (facetSet !== undefined && !facetSet.has(stem)) continue;
    seen.add(stem);
    let baseWeight = CONCEPT_WEIGHT_OVERRIDES.get(stem) ?? 1;
    let expansions = THESAURUS_RAW.get(stem);
    if (expansions === undefined && token.length >= 5) {
      const repaired = typoRepairThesaurusKey(token);
      if (repaired !== undefined) expansions = repaired;
    }
    concepts.push({
      stem,
      expansions: expansions ?? [],
      weight: focusStems.has(stem) ? baseWeight * QUESTION_FOCUS_MULTIPLIER : baseWeight,
    });
    if (concepts.length >= 24) break;
  }
  if (queryConceptsCache.size >= QUERY_CONCEPT_CACHE_LIMIT) {
    const oldest = queryConceptsCache.keys().next().value;
    if (oldest !== undefined) queryConceptsCache.delete(oldest);
  }
  queryConceptsCache.set(query, concepts);
  return concepts;
}

function isAssistantRecallQuery(query: string): boolean {
  return /\b(?:you\s+(?:mentioned|said|recommended|suggested|provided|gave|referred|told|listed|described|discussed)|(?:remind|tell)\s+me\b|your\s+(?:previous|recommendation|suggestions|list|advice))\b/iu.test(
    query,
  );
}

interface UnitScore {
  score: number;
  primary: number;
  role: ConversationRole;
}

interface PreparedConcept {
  stem: string;
  weight: number;
  expansionGroups: readonly (readonly string[])[];
  weightedForms: Array<{ form: string; idf: number }> | undefined;
  maxPresentIdf: number;
}

function prepareConcepts(
  concepts: readonly QueryConcept[],
  formStats?: ConversationFormStats,
): { prepared: PreparedConcept[]; totalWeight: number } {
  let totalWeight = 0;
  const corpusSize = formStats?.totalDocs ?? 0;
  const prepared: PreparedConcept[] = concepts.map((concept) => {
    totalWeight += concept.weight;
    let weightedForms: Array<{ form: string; idf: number }> | undefined;
    let maxPresentIdf = 0;
    if (formStats !== undefined && concept.expansions.length > 0) {
      weightedForms = [];
      for (const forms of concept.expansions) {
        for (const form of forms) {
          const df = formStats.formDf.get(form);
          if (df === undefined) continue;
          const idf = Math.log((corpusSize + 1) / (df + 1)) + 0.05;
          weightedForms.push({ form, idf });
          if (idf > maxPresentIdf) maxPresentIdf = idf;
        }
      }
    }
    return {
      stem: concept.stem,
      weight: concept.weight,
      expansionGroups: concept.expansions,
      weightedForms,
      maxPresentIdf,
    };
  });
  return { prepared, totalWeight };
}

function scoreTokenSet(
  tokenRaws: ReadonlySet<string>,
  tokenStems: ReadonlySet<string>,
  preparedConcepts: readonly PreparedConcept[],
  totalWeight: number,
  tokenPrefixStems?: ReadonlySet<string>,
): { score: number; primary: number } {
  if (preparedConcepts.length === 0 || tokenStems.size === 0) return { score: 0, primary: 0 };
  let matchedWeight = 0;
  let primaryWeight = 0;
  for (const concept of preparedConcepts) {
    let primaryMatched = tokenStems.has(concept.stem);
    if (!primaryMatched && concept.stem.length >= 4) {
      if (tokenPrefixStems !== undefined) {
        primaryMatched = tokenPrefixStems.has(concept.stem);
      } else {
        for (const documentStem of tokenStems) {
          if (
            documentStem.startsWith(concept.stem) &&
            documentStem.length <= concept.stem.length + 3
          ) {
            primaryMatched = true;
            break;
          }
        }
      }
    }
    if (primaryMatched) {
      matchedWeight += concept.weight;
      primaryWeight += concept.weight;
      continue;
    }
    if (concept.weightedForms !== undefined) {
      if (concept.expansionGroups.length === 0) continue;
      let bestMatchedIdf = 0;
      for (const entry of concept.weightedForms) {
        if (tokenRaws.has(entry.form) && entry.idf > bestMatchedIdf) {
          bestMatchedIdf = entry.idf;
        }
      }
      if (bestMatchedIdf > 0) {
        const rarity =
          concept.maxPresentIdf > 0
            ? Math.min(1, Math.max(0, bestMatchedIdf / concept.maxPresentIdf))
            : 0.6;
        const strength = Math.min(
          EXPANSION_MATCH_CAP,
          EXPANSION_MATCH_BASE + (EXPANSION_MATCH_CAP - EXPANSION_MATCH_BASE) * rarity,
        );
        matchedWeight += concept.weight * strength;
      }
      continue;
    }
    let matchedForms: Set<string> | undefined;
    for (const forms of concept.expansionGroups) {
      for (const form of forms) {
        if (tokenRaws.has(form)) {
          if (matchedForms === undefined) matchedForms = new Set<string>();
          matchedForms.add(form);
          break;
        }
      }
    }
    if (matchedForms !== undefined && matchedForms.size > 0) {
      const strength = Math.min(
        EXPANSION_MATCH_CAP,
        EXPANSION_MATCH_BASE + EXPANSION_EXTRA_STEP * (matchedForms.size - 1),
      );
      matchedWeight += concept.weight * strength;
    }
  }
  if (totalWeight <= 0) return { score: 0, primary: 0 };
  return {
    score: matchedWeight / totalWeight,
    primary: primaryWeight / totalWeight,
  };
}

const SPLIT_SENTENCES_CACHE_LIMIT = 2048;
const splitSentencesCache = new Map<string, string[]>();

function splitSentences(content: string): string[] {
  const cachedSentences = splitSentencesCache.get(content);
  if (cachedSentences !== undefined) return cachedSentences;
  const sentences = content
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (splitSentencesCache.size >= SPLIT_SENTENCES_CACHE_LIMIT) {
    const oldest = splitSentencesCache.keys().next().value;
    if (oldest !== undefined) splitSentencesCache.delete(oldest);
  }
  splitSentencesCache.set(content, sentences);
  return sentences;
}

interface TokenSets {
  raws: Set<string>;
  stems: Set<string>;
  prefixStems: Set<string>;
  sequence: string[];
}

const TOKEN_SETS_CACHE_LIMIT = 4096;
const tokenSetsCache = new Map<string, TokenSets>();

function tokenSets(content: string): TokenSets {
  const cached = tokenSetsCache.get(content);
  if (cached !== undefined) return cached;
  const raws = new Set<string>();
  const stems = new Set<string>();
  const sequence: string[] = [];
  for (const token of tokenize(content)) {
    // Raw forms keep short verb complements ("got", "made", "like") available
    // to the thesaurus matcher; stems/sequence drop function words.
    raws.add(token);
    if (isConversationStopword(token)) continue;
    stems.add(retrievalStem(token));
    sequence.push(token);
  }
  const prefixStems = new Set<string>();
  for (const documentStem of stems) {
    if (documentStem.length <= 4) continue;
    const minLength = Math.max(4, documentStem.length - 3);
    for (let length = minLength; length < documentStem.length; length += 1) {
      prefixStems.add(documentStem.slice(0, length));
    }
  }
  const sets = { raws, stems, prefixStems, sequence };
  if (tokenSetsCache.size >= TOKEN_SETS_CACHE_LIMIT) {
    const oldest = tokenSetsCache.keys().next().value;
    if (oldest !== undefined) tokenSetsCache.delete(oldest);
  }
  tokenSetsCache.set(content, sets);
  return sets;
}

function hasAgeExpressionSequence(sequence: readonly string[]): boolean {
  for (let index = 0; index < sequence.length; index += 1) {
    const token = sequence[index] as string;
    if (token === "years" && sequence.includes("old")) return true;
    if (!/^\d{1,3}(?:0s|st|nd|rd|th)?s?$/u.test(token)) continue;
    if (/^\d0s$/u.test(token)) return true;
    const window = sequence
      .slice(Math.max(0, index - 2), Math.min(sequence.length, index + 3))
      .join(" ");
    if (
      /\b(?:years?\s+old|year-old|aged?|age|birthday|turned?|considered|young|decade|twenties|thirties|forties|fifties|sixties|seventies|in (?:my|his|her|their))\b/u.test(
        window,
      )
    ) {
      return true;
    }
  }
  return false;
}

/** True when any user turn states a speaker age expression ("32", "in my 30s"). */
export function conversationHasAgeExpression(text: string): boolean {
  for (const turn of parseConversationTurns(text)) {
    if (turn.role !== "user") continue;
    if (hasAgeExpressionSequence(tokenSets(turn.content).sequence)) return true;
  }
  return false;
}

/**
 * Score how well a document answers a conversational query from its local
 * dialogue turns. Non-transcript documents return `{ transcript: false }`.
 */
function scoreConversationRecallUncached(
  query: string,
  text: string,
  options: ConversationRecallOptions = {},
): ConversationRecallScore {
  const turns = parseConversationTurns(text);
  if (turns.length < 2) {
    return { transcript: false, score: 0, primaryCoverage: 0, bestRole: "other" };
  }
  const formStats = options.formStats;
  const structural = classifyConversationalCoverageNeed(query) !== "single_fact";
  const concepts = buildQueryConcepts(query);
  if (concepts.length === 0) {
    return { transcript: true, score: 0, primaryCoverage: 0, bestRole: "other" };
  }
  const { prepared: preparedConcepts, totalWeight: conceptTotalWeight } = prepareConcepts(
    concepts,
    formStats,
  );
  const assistantPriority = isAssistantRecallQuery(query);
  const assistantSecondaryWeight = structural
    ? Math.min(SECONDARY_ROLE_WEIGHT, 0.58)
    : SECONDARY_ROLE_WEIGHT;
  const userWeight = assistantPriority ? assistantSecondaryWeight : PRIMARY_ROLE_WEIGHT;
  const assistantWeight = assistantPriority ? PRIMARY_ROLE_WEIGHT : assistantSecondaryWeight;
  const roleWeight = (role: ConversationRole): number =>
    role === "user" ? userWeight : role === "assistant" ? assistantWeight : 0.65;
  const asksAboutSpeaker =
    !assistantPriority &&
    (isFirstPersonPersonal(query) ||
      /\b(?:i|me|my|mine|we|us|our)\b/iu.test(query));
  const asksAboutAge =
    /\b(?:years?\s+(?:older|younger)|how\s+old|age|aged|how\s+many\s+years\s+(?:will|would|am|was|have|has|did|do|old|since))\b/iu.test(
      query,
    );
  const hasAgeExpression = (sequence: readonly string[]): boolean =>
    asksAboutAge && hasAgeExpressionSequence(sequence);
  const querySequence = tokenize(query).filter((token) => !isConversationStopword(token));
  const queryBigrams = new Set<string>();
  for (let index = 0; index + 1 < querySequence.length; index += 1) {
    queryBigrams.add(`${querySequence[index]} ${querySequence[index + 1]}`);
  }

  let best: UnitScore = { score: 0, primary: 0, role: "other" };
  let factBest = 0;
  let unitsScored = 0;
  const consider = (content: string, role: ConversationRole): void => {
    if (unitsScored >= MAX_LOCAL_UNITS) return;
    const sets = tokenSets(content);
    if (sets.stems.size === 0) return;
    unitsScored += 1;
    const raw = scoreTokenSet(
      sets.raws,
      sets.stems,
      preparedConcepts,
      conceptTotalWeight,
      sets.prefixStems,
    );
    const standaloneAge =
      structural &&
      asksAboutAge &&
      role === "user" &&
      raw.score === 0 &&
      hasAgeExpression(sets.sequence);
    if (raw.score === 0 && !standaloneAge) return;
    let combined =
      (1 - PRIMARY_COVERAGE_WEIGHT) * raw.score + PRIMARY_COVERAGE_WEIGHT * raw.primary;
    if (queryBigrams.size > 0 && sets.sequence.length > 1) {
      let matchedBigrams = 0;
      for (let index = 0; index + 1 < sets.sequence.length; index += 1) {
        if (queryBigrams.has(`${sets.sequence[index]} ${sets.sequence[index + 1]}`)) {
          matchedBigrams += 1;
        }
      }
      if (matchedBigrams > 0) {
        combined +=
          PHRASE_ADJACENCY_WEIGHT * Math.min(1, matchedBigrams / queryBigrams.size);
      }
    }
    combined *= roleWeight(role);
    if (asksAboutSpeaker && role === "user" && raw.score > 0) combined += USER_FACT_BONUS;
    if (hasAgeExpression(sets.sequence)) {
      combined = Math.max(combined, 0.28) + AGE_EXPRESSION_BONUS;
    }
    if (structural && role === "user" && raw.score > 0) {
      const lowerContent = content.toLowerCase();
      const factCue = FACT_SENTENCE_CUE.test(lowerContent);
      if (factCue) combined += 0.08;
      if (!factCue && PLANNING_SENTENCE_CUE.test(lowerContent)) combined -= 0.05;
    }
    combined = Math.min(1, combined);
    if (combined > best.score) {
      best = { score: combined, primary: raw.primary, role };
    }
    if (structural && role === "user" && raw.score > 0) {
      const trimmed = content.trim();
      const lowerContent = trimmed.toLowerCase();
      const factCue = FACT_SENTENCE_CUE.test(lowerContent);
      const planningOnly =
        PLANNING_SENTENCE_CUE.test(lowerContent) && !factCue;
      const questionOnly = trimmed.endsWith("?") && !factCue;
      if (!planningOnly && !questionOnly) factBest = Math.max(factBest, combined);
    }
  };

  // Score every complete turn first so a decisive late-session user turn is
  // never starved by long earlier assistant paragraphs; then refine to the
  // best local sentence inside long turns.
  for (const turn of turns) {
    consider(turn.content, turn.role);
    if (unitsScored >= MAX_LOCAL_UNITS) break;
  }
  if (unitsScored < MAX_LOCAL_UNITS) {
    for (const turn of turns) {
      const sentences = splitSentences(turn.content);
      if (sentences.length > 1) {
        for (const sentence of sentences) {
          consider(sentence, turn.role);
          if (unitsScored >= MAX_LOCAL_UNITS) break;
        }
      }
      if (unitsScored >= MAX_LOCAL_UNITS) break;
    }
  }

  // Role-union coverage: a speaker's facts/preferences may be spread across
  // several of their turns (one accessory per turn), so the union of the
  // primary role's turns is scored alongside the best single turn/sentence.
  const unionRole: ConversationRole = assistantPriority ? "assistant" : "user";
  const unionRaws = new Set<string>();
  const unionStems = new Set<string>();
  const unionSequence: string[] = [];
  for (const turn of turns) {
    if (turn.role !== unionRole) continue;
    const sets = tokenSets(turn.content);
    for (const raw of sets.raws) unionRaws.add(raw);
    for (const stem of sets.stems) unionStems.add(stem);
    for (const token of sets.sequence) unionSequence.push(token);
  }
  let score = best.score;
  let primaryCoverage = best.primary;
  let bestRole: ConversationRole = best.role;
  if (structural && factBest > score) {
    score = factBest;
    bestRole = "user";
  }
  const unionPrefixStems = new Set<string>();
  for (const documentStem of unionStems) {
    if (documentStem.length <= 4) continue;
    const minLength = Math.max(4, documentStem.length - 3);
    for (let length = minLength; length < documentStem.length; length += 1) {
      unionPrefixStems.add(documentStem.slice(0, length));
    }
  }
  const unionRaw = scoreTokenSet(
    unionRaws,
    unionStems,
    preparedConcepts,
    conceptTotalWeight,
    unionPrefixStems,
  );
  if (!assistantPriority && unionRaw.score > 0) {
    let unionCombined =
      (1 - PRIMARY_COVERAGE_WEIGHT) * unionRaw.score +
      PRIMARY_COVERAGE_WEIGHT * unionRaw.primary;
    if (asksAboutSpeaker && unionRole === "user" && unionRaw.score > 0) {
      unionCombined += USER_FACT_BONUS;
    }
    if (hasAgeExpression(unionSequence)) unionCombined += AGE_EXPRESSION_BONUS;
    unionCombined = Math.min(1, ROLE_UNION_BLEND * unionCombined);
    if (unionCombined > score) {
      score = unionCombined;
      primaryCoverage = unionRaw.primary;
      bestRole = unionRole;
    }
  }
  return {
    transcript: true,
    score,
    primaryCoverage,
    bestRole,
  };
}

const CONVERSATION_RECALL_CACHE_QUERY_LIMIT = 32;
const CONVERSATION_RECALL_CACHE_TEXT_LIMIT = 512;
const conversationRecallCache = new Map<
  string,
  Map<string, { formStats: ConversationFormStats | undefined; score: ConversationRecallScore }>
>();

export function scoreConversationRecall(
  query: string,
  text: string,
  options: ConversationRecallOptions = {},
): ConversationRecallScore {
  const formStats = options.formStats;
  let bucket = conversationRecallCache.get(query);
  const cached = bucket?.get(text);
  if (cached !== undefined && cached.formStats === formStats) {
    conversationRecallCache.delete(query);
    conversationRecallCache.set(query, bucket!);
    return cached.score;
  }
  const score = scoreConversationRecallUncached(query, text, options);
  if (bucket === undefined) {
    bucket = new Map();
    conversationRecallCache.set(query, bucket);
    if (conversationRecallCache.size > CONVERSATION_RECALL_CACHE_QUERY_LIMIT) {
      const oldestQuery = conversationRecallCache.keys().next().value;
      if (oldestQuery !== undefined && oldestQuery !== query) {
        conversationRecallCache.delete(oldestQuery);
      }
    }
  } else {
    conversationRecallCache.delete(query);
    conversationRecallCache.set(query, bucket);
  }
  if (bucket.size >= CONVERSATION_RECALL_CACHE_TEXT_LIMIT && !bucket.has(text)) {
    const oldestText = bucket.keys().next().value;
    if (oldestText !== undefined) bucket.delete(oldestText);
  }
  bucket.set(text, { formStats, score });
  return score;
}
