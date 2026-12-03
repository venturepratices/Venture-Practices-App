import Link from "next/link";
import { ArrowLeft, Clock, Flame, MoreVertical } from "lucide-react";

import { cn } from "@/lib/utils";

// Static walkthrough of Hot 100 for Ben and Robert — no data, no client state.
// Native <details>/<summary> for the FAQ so it works with JS disabled too.

const TOC: { href: string; label: string }[] = [
  { href: "#basics", label: "The 3 ideas to hold onto" },
  { href: "#whats-in", label: "What belongs in your 100" },
  { href: "#heat", label: "Heat colors" },
  { href: "#score", label: "The score ring" },
  { href: "#do-this", label: "“Do this next” + streak" },
  { href: "#monday", label: "Monday Top 3" },
  { href: "#adding", label: "Adding and swapping" },
  { href: "#settings", label: "Your Hot 100 settings" },
  { href: "#routine", label: "A realistic daily routine" },
  { href: "#scenarios", label: "Scenarios and FAQ" },
];

function SectionHeading({ n, id, children }: { n: number; id: string; children: React.ReactNode }) {
  return (
    <h2 id={id} className="mt-10 scroll-mt-20 font-heading text-2xl font-extrabold tracking-tight">
      <span className="mr-2.5 inline-grid size-7 place-items-center rounded-lg bg-primary align-middle text-[13px] font-extrabold text-primary-foreground">
        {n}
      </span>
      {children}
    </h2>
  );
}

function Callout({ accent = "primary", children }: { accent?: "primary" | "coral"; children: React.ReactNode }) {
  return (
    <div
      className={cn(
        "my-2.5 rounded-md border-l-[3px] bg-accent px-3.5 py-2.5 text-[13.5px] text-accent-foreground",
        accent === "coral" ? "border-l-secondary-accent" : "border-l-primary",
      )}
    >
      {children}
    </div>
  );
}

const HEAT_EXAMPLES: {
  rank: number;
  heat: "hot" | "warm" | "stale";
  name: string;
  person: string;
  stage: string;
  score: number;
  since: string;
}[] = [
  { rank: 1, heat: "hot", name: "Westside Smiles", person: "Marcus Ellison · Owner / Dentist", stage: "Proposal", score: 82, since: "Hot · 1d" },
  { rank: 14, heat: "warm", name: "Sunrise Family Dental", person: "Sarah Chen · Office Manager", stage: "Discovery", score: 58, since: "Warm · 6d" },
  { rank: 47, heat: "stale", name: "Clear Creek Dental", person: "Anthony Vargas · Dentist", stage: "Reconnect", score: 31, since: "Stale · 21d" },
];

const BAR: Record<"hot" | "warm" | "stale", string> = {
  hot: "bg-secondary-accent",
  warm: "bg-status-warning-foreground",
  stale: "bg-muted-foreground",
};
const RING: Record<"hot" | "warm" | "stale", string> = {
  hot: "stroke-secondary-accent",
  warm: "stroke-primary",
  stale: "stroke-muted-foreground",
};
const CHIP: Record<"hot" | "warm" | "stale", string> = {
  hot: "bg-status-danger text-status-danger-foreground",
  warm: "bg-status-warning text-status-warning-foreground",
  stale: "bg-status-neutral text-status-neutral-foreground",
};

function ScoreRing({ score, heat, size = "sm" }: { score: number; heat: "hot" | "warm" | "stale"; size?: "sm" | "lg" }) {
  const r = size === "lg" ? 28 : 16;
  const c = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(100, score));
  const box = size === "lg" ? "size-16" : "size-11";
  const viewBox = size === "lg" ? "0 0 68 68" : "0 0 40 40";
  const cxy = size === "lg" ? 34 : 20;
  return (
    <div className={cn("relative shrink-0", box)} role="img" aria-label={`Score ${pct} out of 100`}>
      <svg viewBox={viewBox} className="size-full -rotate-90">
        <circle cx={cxy} cy={cxy} r={r} fill="none" strokeWidth="4" className="stroke-muted" />
        <circle
          cx={cxy}
          cy={cxy}
          r={r}
          fill="none"
          strokeWidth="4"
          strokeLinecap="round"
          strokeDasharray={`${(pct / 100) * c} ${c}`}
          className={RING[heat]}
        />
      </svg>
      <span className={cn("absolute inset-0 flex items-center justify-center font-bold tabular-nums", size === "lg" ? "text-base" : "text-[12px]")}>
        {pct}
      </span>
    </div>
  );
}

const SCORE_EXAMPLES: { name: string; note: string; score: number; heat: "hot" | "warm" | "stale"; fit: string; intent: string }[] = [
  { name: "Westside Smiles", note: "Big referral deal, replied yesterday, 6 touches in 2 weeks.", score: 82, heat: "hot", fit: "High", intent: "High" },
  { name: "Sunrise Family Dental", note: "Fits our ideal customer, but they went quiet 6 days ago.", score: 58, heat: "warm", fit: "High", intent: "Low" },
  { name: "Clear Creek Dental", note: "Cold outreach, 3 weeks dark, no activity on their end.", score: 31, heat: "stale", fit: "Mid", intent: "None" },
];

const ROUTINE: { when: string; what: React.ReactNode }[] = [
  { when: "7:30am", what: <><strong>Slack digest hits.</strong> Glance at your Top 3 and any accounts that went stale over the weekend. Takes 20 seconds.</> },
  { when: "8:00am", what: <><strong>Open Hot 100</strong> (link in the digest). Start at #1. Read the &ldquo;Do this next&rdquo; bar. Do it, or decide you&rsquo;ll do it today.</> },
  { when: "Mid-morning", what: <><strong>Between calls, work your way down.</strong> Not to #100 &mdash; just until you&rsquo;ve touched 3&ndash;5 at the top. Hit Do it each time.</> },
  { when: "After lunch", what: <><strong>Scan the Warm band.</strong> Anyone slipping toward Stale? A 2-line, specific message is enough to keep the heat.</> },
  { when: "End of day", what: <><strong>5-minute cleanup.</strong> Drop anything stale 15+ days you can&rsquo;t name a reason to call. Add anything worth a slot.</> },
  { when: "Monday only", what: <><strong>Pick your Top 3 for the week.</strong> Shows at the top of your list, in your digest, and on your Sales dashboard tile.</> },
];

const FAQ: { q: string; a: React.ReactNode }[] = [
  {
    q: "A rep I haven’t touched in 3 weeks just texted me back. What happens?",
    a: (
      <>
        <p className="m-0">
          The next time you log an activity (or the nightly refresh runs, whichever comes first), their heat flips from{" "}
          <strong>Stale</strong> to <strong>Hot</strong> and their score re-calculates. Intent just jumped, so the ring goes
          up. Their rank won&rsquo;t move on its own &mdash; you still re-order &mdash; but they&rsquo;ll be hard to miss at
          the top of the Stale band with a fresh Hot chip.
        </p>
        <p className="mb-0 mt-2">
          <strong>What to do:</strong> bump them up to your Top 10 right away. A &ldquo;went quiet then came back&rdquo;
          reply is one of the highest-intent signals in sales.
        </p>
      </>
    ),
  },
  {
    q: "Can I add a lead, or only a deal?",
    a: (
      <>
        <p className="m-0">
          Both. The flame button shows on the lead panel too. When you later convert the lead to a deal, the Hot 100 entry
          follows the deal &mdash; it doesn&rsquo;t drop off and you don&rsquo;t have to re-add it.
        </p>
        <p className="mb-0 mt-2">
          <strong>Example:</strong> Marcus from Westside Smiles came in as a Marketing Inbox lead. You added him at #43.
          Three days later you convert the lead &mdash; the entry still says Westside Smiles, still at #43, but now it
          points to the deal.
        </p>
      </>
    ),
  },
  {
    q: "My list is at 100 and a huge opportunity just came in. Now what?",
    a: (
      <>
        <p className="m-0">
          Hit <strong>Add to Hot 100</strong> on the new deal. The swap dialog shows your 5 coldest entries. Pick one to
          drop &mdash; usually the one with the highest &ldquo;days stale&rdquo; number and the lowest score. The new
          account lands at #100 and you drag it up to where you think it belongs.
        </p>
        <p className="mb-0 mt-2">
          <strong>Don&rsquo;t fight the limit.</strong> If 3 new big fish land in one week, that&rsquo;s 3 swaps, not 3
          extra slots. The discipline is the feature.
        </p>
      </>
    ),
  },
  {
    q: "Does Robert see Ben’s Hot 100? Does the admin?",
    a: (
      <>
        <p className="m-0">
          Each person has their own list. By default, <strong>only admins</strong> can see other people&rsquo;s lists
          &mdash; Robert can&rsquo;t look at Ben&rsquo;s, and Ben can&rsquo;t look at Robert&rsquo;s. If you want your
          manager to be able to coach off your list without asking, change <em>Visibility</em> in your settings.
        </p>
        <p className="mb-0 mt-2">
          The Monday digest DM is always just yours. The team Sales channel never posts anyone&rsquo;s Hot 100.
        </p>
      </>
    ),
  },
  {
    q: "I missed Monday. Can I still set a Top 3 on Tuesday?",
    a: (
      <p className="m-0">
        Yes. The Top 3 strip just means &ldquo;the three I&rsquo;m committing to this week&rdquo; &mdash; you can set or
        change them any day. If you set it Tuesday, the digest next Monday reminds you to pick fresh ones for the new
        week.
      </p>
    ),
  },
  {
    q: "What if I accidentally drop someone?",
    a: (
      <p className="m-0">
        Dropping removes them from your Hot 100 &mdash; it does <strong>not</strong> delete the deal or lead. The deal is
        still in your pipeline, the contact is still in Contacts, every activity and note is still there. You can re-add
        them at any time by opening their panel and hitting the flame button again.
      </p>
    ),
  },
  {
    q: "Does my streak break if I’m on vacation?",
    a: (
      <p className="m-0">
        Yes, today. The current rule is simple on purpose: a weekday with no <strong>Do it</strong> resets the streak. If
        this becomes annoying once people are really using it, we&rsquo;ll add a &ldquo;pause while out of office&rdquo;
        toggle. For now, if you&rsquo;re away, your streak is going to reset &mdash; don&rsquo;t let the number become the
        goal.
      </p>
    ),
  },
];

export function HotHundredGuide() {
  return (
    <div className="mx-auto w-full max-w-[880px] p-4 sm:p-6">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4 border-b pb-5">
        <div>
          <span className="mb-2.5 inline-block rounded-full bg-muted px-2.5 py-0.5 text-[11px] font-bold tracking-wide text-slate-600 uppercase dark:text-muted-foreground">
            Hot 100 · Quick guide
          </span>
          <h1 className="m-0 font-heading text-[clamp(32px,5vw,44px)] leading-[1.02] font-extrabold tracking-tight">
            How Hot <span className="text-secondary-accent">100</span> works
          </h1>
          <p className="mt-2.5 mb-0 max-w-[58ch] text-[13.5px] text-muted-foreground">
            Your personal, ranked list of the hundred deals and leads you should work first &mdash; with worked examples
            and real scenarios, not just definitions.
          </p>
        </div>
        <Link
          href="/sales/hot-100"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border px-3 py-1.5 text-[13px] font-semibold hover:border-primary hover:text-primary"
        >
          <ArrowLeft className="size-3.5" aria-hidden /> Back to my Hot 100
        </Link>
      </div>

      <nav className="rounded-lg border bg-muted px-4 py-3.5 text-[13px]">
        <strong className="mb-2 block text-[11px] font-bold tracking-wide text-slate-600 uppercase dark:text-muted-foreground">
          What&rsquo;s in this guide
        </strong>
        <ol className="m-0 grid grid-cols-1 gap-x-6 gap-y-1 pl-5 sm:grid-cols-2">
          {TOC.map((item, i) => (
            <li key={item.href}>
              <a href={item.href} className="hover:text-primary hover:underline">
                {i + 1}. {item.label}
              </a>
            </li>
          ))}
        </ol>
      </nav>

      <SectionHeading n={1} id="basics">
        The 3 ideas to hold onto
      </SectionHeading>
      <p className="text-muted-foreground">Everything else is mechanics. Remember these three and you&rsquo;re using it right.</p>
      <div className="mt-3.5 grid gap-3 sm:grid-cols-3">
        {[
          { n: "1", title: "Rank them", body: "Up to 100 accounts, in order of who is most likely to close next. #1 is where your energy goes first." },
          { n: "2", title: "Work the top", body: "Start every day at the top of the list. Don’t scroll looking for comfort — it already decided where to start." },
          { n: "3", title: "Do it every day", body: "Hit Do it on at least one account each day. That’s your streak. Miss a day, it resets." },
        ].map((idea) => (
          <div key={idea.n} className="rounded-lg border bg-card p-3.5">
            <div className="font-heading text-2xl leading-none font-extrabold tracking-tight text-secondary-accent">{idea.n}</div>
            <h4 className="mt-1 mb-1 text-[15px] font-bold">{idea.title}</h4>
            <p className="m-0 text-[13px] text-muted-foreground">{idea.body}</p>
          </div>
        ))}
      </div>

      <SectionHeading n={2} id="whats-in">
        What belongs in your 100
      </SectionHeading>
      <p>
        Think of it as <strong>&ldquo;who do I actually plan to try to close in the next 30 to 90 days?&rdquo;</strong> Not
        everything in your pipeline &mdash; just the hundred you&rsquo;d defend in a stand-up if someone asked,{" "}
        <em>&ldquo;why these?&rdquo;</em>
      </p>
      <Callout>
        <strong>Good candidates:</strong> warm referrals with a face attached, leads that already filled out Check
        Availability, deals that got close before and went quiet, and accounts a partner asked you to pursue.
      </Callout>
      <Callout accent="coral">
        <strong>Weaker candidates:</strong> a 2-year-old cold list, a name you don&rsquo;t remember meeting, a deal
        you&rsquo;ve already lost twice. These clog the top and crowd out real shots.
      </Callout>
      <p>
        If your 100 is already full and a bigger fish lands, swap &mdash; don&rsquo;t stack. Hot 100 is{" "}
        <strong>intentionally</strong> finite so you can&rsquo;t dodge the choice.
      </p>

      <SectionHeading n={3} id="heat">
        Heat colors
      </SectionHeading>
      <p className="text-muted-foreground">The thick bar beside the rank tells you, at a glance, how long since anyone touched this account.</p>
      <div className="mt-3.5 flex flex-col gap-2.5">
        {HEAT_EXAMPLES.map((row) => (
          <div key={row.rank} className="grid grid-cols-[28px_1fr_auto] items-center gap-3.5 rounded-lg border bg-card p-3">
            <span className="relative h-full">
              <span className="font-heading text-lg leading-none font-extrabold text-muted-foreground tabular-nums">{row.rank}</span>
            </span>
            <div className="flex min-w-0 items-center gap-3">
              <span className={cn("h-11 w-1.5 shrink-0 rounded-full", BAR[row.heat])} aria-hidden />
              <div className="min-w-0">
                <div className="truncate text-[14.5px] font-bold">{row.name}</div>
                <div className="truncate text-xs text-muted-foreground">{row.person}</div>
                <span className="mt-1 inline-block rounded-full bg-muted px-2 py-0.5 text-[11px] font-semibold text-slate-600 dark:text-muted-foreground">
                  {row.stage}
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <ScoreRing score={row.score} heat={row.heat} />
              <span className={cn("rounded-full px-2 py-0.5 text-[11px] font-bold", CHIP[row.heat])}>{row.since}</span>
            </div>
          </div>
        ))}
      </div>
      <div className="mt-3.5 grid gap-3 sm:grid-cols-3">
        <div className="rounded-lg border bg-card p-3.5">
          <h4 className="m-0 flex items-center gap-2 text-[13.5px] font-bold">
            <span className="size-2.5 rounded-sm bg-secondary-accent" aria-hidden /> Hot
            <span className="ml-auto rounded-full bg-status-danger px-2 py-0.5 text-[10.5px] font-bold text-status-danger-foreground">0&ndash;3 days</span>
          </h4>
          <p className="mt-1.5 mb-0 text-[12.5px] text-muted-foreground">
            Touched inside the last 3 days. <em className="font-semibold text-foreground not-italic">Keep momentum:</em>{" "}
            finish what&rsquo;s open &mdash; send the proposal, book the follow-up call, close the loop.
          </p>
        </div>
        <div className="rounded-lg border bg-card p-3.5">
          <h4 className="m-0 flex items-center gap-2 text-[13.5px] font-bold">
            <span className="size-2.5 rounded-sm bg-status-warning-foreground" aria-hidden /> Warm
            <span className="ml-auto rounded-full bg-status-warning px-2 py-0.5 text-[10.5px] font-bold text-status-warning-foreground">4&ndash;14 days</span>
          </h4>
          <p className="mt-1.5 mb-0 text-[12.5px] text-muted-foreground">
            Slipping. <em className="font-semibold text-foreground not-italic">Re-engage this week.</em> A short, specific
            message beats a generic check-in &mdash; reference the last thing you talked about.
          </p>
        </div>
        <div className="rounded-lg border bg-card p-3.5">
          <h4 className="m-0 flex items-center gap-2 text-[13.5px] font-bold">
            <span className="size-2.5 rounded-sm bg-muted-foreground" aria-hidden /> Stale
            <span className="ml-auto rounded-full bg-status-neutral px-2 py-0.5 text-[10.5px] font-bold text-status-neutral-foreground">15+ days</span>
          </h4>
          <p className="mt-1.5 mb-0 text-[12.5px] text-muted-foreground">
            At risk of auto-drop. <em className="font-semibold text-foreground not-italic">Decide:</em> revive with a
            real reason to call, or drop so the slot can hold a real shot.
          </p>
        </div>
      </div>

      <SectionHeading n={4} id="score">
        The score ring &mdash; Fit × Intent
      </SectionHeading>
      <p>
        Each row shows a ring from <strong>0 to 100</strong>. It&rsquo;s two things multiplied: <strong>Fit</strong> (does
        this account look like the kind we win?) and <strong>Intent</strong> (are they showing signs of acting now?).
      </p>
      <p className="text-muted-foreground">You never calculate it &mdash; the app does. Knowing what moves it helps you read your list faster.</p>
      <div className="mt-3.5 grid gap-3 sm:grid-cols-3">
        {SCORE_EXAMPLES.map((card) => (
          <div key={card.name} className="flex items-center gap-3.5 rounded-lg border bg-card p-4">
            <ScoreRing score={card.score} heat={card.heat} size="lg" />
            <div className="min-w-0">
              <div className="text-[13.5px] font-bold">{card.name}</div>
              <p className="m-0 mt-0.5 text-[12px] text-muted-foreground">{card.note}</p>
              <div className="mt-1.5 flex gap-2.5 text-[11px] text-muted-foreground">
                <span>
                  Fit <strong className="font-bold text-foreground">{card.fit}</strong>
                </span>
                <span>
                  Intent <strong className="font-bold text-foreground">{card.intent}</strong>
                </span>
              </div>
            </div>
          </div>
        ))}
      </div>
      <Callout>
        <strong>Rule of thumb:</strong> 70+ means <em>close soon</em>, 40&ndash;69 means <em>nurture carefully</em>, under
        40 means <em>revive it or drop it</em>. Don&rsquo;t fall in love with a ring in the 20s &mdash; the math is
        telling you something.
      </Callout>

      <SectionHeading n={5} id="do-this">
        The &ldquo;Do this next&rdquo; bar
      </SectionHeading>
      <p>
        Every row has one. It&rsquo;s the single, specific action the system thinks will move that account forward right
        now. Sometimes it&rsquo;s <em>&ldquo;send the proposal&rdquo;</em>, sometimes it&rsquo;s{" "}
        <em>&ldquo;reconnect &mdash; no touch in 11 days&rdquo;</em>.
      </p>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-3.5">
        <div className="min-w-0">
          <div className="text-[11px] font-bold tracking-wide text-muted-foreground uppercase">Do this next on Westside Smiles</div>
          <div className="mt-0.5 text-[14px] font-semibold">
            Send the proposal &mdash; <em className="font-bold text-primary not-italic">Marcus replied yesterday asking for one.</em>
          </div>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-secondary-accent px-3.5 py-1.5 text-[13px] font-bold text-secondary-accent-foreground">
          Do it
        </span>
      </div>
      <h3 className="mt-4 mb-1 font-heading text-base font-bold">Why the Do it button matters</h3>
      <p>
        Tapping <strong>Do it</strong> logs that you did the action and bumps your <strong>streak</strong>. Every weekday
        you log at least one, the streak goes up. Miss a weekday, it resets to zero.
      </p>
      <Callout accent="coral">
        <strong>Example:</strong> Ben&rsquo;s on a 12-day streak. Monday he hits Do it on Westside Smiles after sending
        the proposal &mdash; streak becomes <strong>13</strong>. Tuesday he&rsquo;s stuck in meetings and doesn&rsquo;t log
        anything &mdash; Wednesday morning, the streak is back to <strong>0</strong>. The point isn&rsquo;t the number,
        it&rsquo;s that <em>every working day gets at least one deliberate top-of-list touch</em>.
      </Callout>

      <SectionHeading n={6} id="monday">
        Monday Top 3
      </SectionHeading>
      <p>
        On Mondays, you commit to <strong>three accounts</strong> you will move that week. That&rsquo;s your public
        answer when someone asks, <em>&ldquo;what are you working on?&rdquo;</em>
      </p>
      <div className="mt-3 grid gap-2.5 sm:grid-cols-3">
        {[
          { n: 1, name: "Westside Smiles", note: "Send proposal, confirm Thursday call." },
          { n: 2, name: "Lighthouse Dental Group", note: "Multi-location follow-up with Priya." },
          { n: 3, name: "Sunrise Family Dental", note: "Re-engage Sarah after 6 quiet days." },
        ].map((pill) => (
          <div key={pill.n} className="rounded-lg border bg-card p-3.5">
            <div className="mb-1 text-[10.5px] font-bold tracking-wide text-secondary-accent uppercase">Monday Top 3 &middot; #{pill.n}</div>
            <div className="text-[14px] font-bold">{pill.name}</div>
            <p className="m-0 mt-0.5 text-[12px] text-muted-foreground">{pill.note}</p>
          </div>
        ))}
      </div>
      <p className="text-muted-foreground">
        You can only pick 3. That&rsquo;s the discipline. You can change them during the week, but ideally you
        don&rsquo;t &mdash; these are your bets for the week, not a to-do list.
      </p>

      <SectionHeading n={7} id="adding">
        Adding (and swapping) accounts
      </SectionHeading>
      <p>
        Any deal or lead can be added. Open its panel and look for the <strong>flame button</strong> in the top-right of
        the header.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2.5 rounded-lg border bg-card p-3.5">
        <div className="min-w-0 flex-1 text-[14px] font-bold">Westside Smiles &mdash; new patient marketing</div>
        <span className="text-xs text-muted-foreground">$6,500 &middot; Discovery</span>
        <span className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-status-danger px-2.5 py-1 text-xs font-semibold text-status-danger-foreground">
          <Flame className="size-3.5" aria-hidden /> Add to Hot 100
        </span>
        <span className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-semibold">Move pipeline</span>
        <span className="inline-flex items-center rounded-md border p-1.5">
          <MoreVertical className="size-3.5" aria-hidden />
        </span>
      </div>
      <p>
        If your 100 is full, the button opens a <strong>swap dialog</strong> showing your 5 coldest entries so you can
        drop one to make room.
      </p>
      <div className="mt-2 rounded-lg border bg-card p-3.5">
        <h4 className="m-0 text-[14px] font-bold">Your list is full. Drop one to add Westside Smiles?</h4>
        <p className="mt-1 mb-2.5 text-[12.5px] text-muted-foreground">
          These are your 5 coldest entries. Picking one drops it and adds the new account at rank 100 &mdash; then you
          re-order from there.
        </p>
        {[
          { rank: 96, name: "Clear Creek Dental", detail: "stale 21d · score 31" },
          { rank: 97, name: "Harbor Dental Arts", detail: "stale 24d · score 28" },
          { rank: 98, name: "Oak Avenue Family", detail: "stale 29d · score 24" },
        ].map((c) => (
          <div key={c.rank} className="mt-1.5 flex items-center gap-2.5 rounded-md border px-2.5 py-2 text-[13px]">
            <span className="w-8 font-bold text-muted-foreground tabular-nums">#{c.rank}</span>
            <span className="flex-1 font-semibold">
              {c.name} <span className="font-normal text-muted-foreground">&middot; {c.detail}</span>
            </span>
            <span className="rounded-full bg-status-neutral px-2 py-0.5 text-[10.5px] font-bold text-status-neutral-foreground">Stale</span>
            <span className="rounded-md border px-2.5 py-1 text-xs font-semibold">Drop</span>
          </div>
        ))}
      </div>
      <Callout>
        <strong>Why swap instead of stack?</strong> Because 100 is the limit on purpose. If you could have 150 you&rsquo;d
        have 150 &mdash; then the real top 10 gets no more attention than #87.
      </Callout>

      <SectionHeading n={8} id="settings">
        Your Hot 100 settings
      </SectionHeading>
      <p className="text-muted-foreground">
        Each person tunes these in <em>Sales settings &rarr; Hot 100</em>. Robert&rsquo;s don&rsquo;t affect Ben&rsquo;s.
      </p>
      <div className="mt-3 flex flex-col gap-2">
        {[
          {
            title: "Auto-drop after N days stale",
            body: "After this many days with no touch, the entry drops itself so the slot opens up. Default 30.",
            value: "30 days",
          },
          {
            title: "Visibility",
            body: "Who can see your Hot 100. Admins always can; the default is “admins only” so your list isn’t a performance review for the whole team.",
            value: "Admins only",
          },
          {
            title: "Monday digest",
            body: "Slack DM at 7am Monday summarizing your Top 3 and any accounts that went stale over the weekend.",
            value: "On",
          },
        ].map((s) => (
          <div key={s.title} className="flex items-center gap-3.5 rounded-lg border bg-card p-3.5">
            <div className="min-w-0 flex-1">
              <div className="text-[13.5px] font-bold">{s.title}</div>
              <p className="m-0 mt-0.5 text-[12.5px] text-muted-foreground">{s.body}</p>
            </div>
            <span className="shrink-0 rounded-full bg-accent px-2.5 py-1 text-xs font-bold text-accent-foreground">{s.value}</span>
          </div>
        ))}
      </div>

      <SectionHeading n={9} id="routine">
        A realistic daily routine
      </SectionHeading>
      <p className="text-muted-foreground">This is what the day looks like if Hot 100 actually does its job for you.</p>
      <div className="mt-3 flex flex-col gap-2">
        {ROUTINE.map((step) => (
          <div key={step.when} className="grid grid-cols-[90px_1fr] gap-3.5 rounded-lg border bg-card p-3">
            <div className="self-start text-[11px] font-extrabold tracking-wide text-primary uppercase">{step.when}</div>
            <div className="text-[13.5px]">{step.what}</div>
          </div>
        ))}
      </div>

      <SectionHeading n={10} id="scenarios">
        Scenarios and FAQ
      </SectionHeading>
      <div className="mt-3 flex flex-col gap-2">
        {FAQ.map((item) => (
          <details key={item.q} className="group rounded-lg border bg-card p-3.5 open:bg-accent">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2.5 text-[14.5px] font-bold [&::-webkit-details-marker]:hidden group-open:text-accent-foreground">
              {item.q}
              <span className="shrink-0 text-xl font-normal text-muted-foreground group-open:hidden">+</span>
              <span className="hidden shrink-0 text-xl font-normal text-accent-foreground group-open:inline">&minus;</span>
            </summary>
            <div className="mt-2.5 text-[13.5px] leading-relaxed group-open:text-accent-foreground [&_strong]:font-bold [&_strong]:text-inherit">
              {item.a}
            </div>
          </details>
        ))}
      </div>

      <Callout accent="coral">
        <strong>One more thing.</strong> Hot 100 is a tool for <em>focus</em>, not a dashboard. If you ever find yourself
        staring at it instead of acting on it, you&rsquo;re using it wrong. Open it, start at the top, hit Do it, close
        the tab.
      </Callout>

      <div className="mt-6 flex items-center gap-1.5 border-t pt-4 text-[13px] text-muted-foreground">
        <Clock className="size-3.5" aria-hidden />
        Keep this page handy &mdash; <Link href="/sales/hot-100" className="font-semibold text-primary hover:underline">jump back to your Hot 100</Link>.
      </div>
    </div>
  );
}
