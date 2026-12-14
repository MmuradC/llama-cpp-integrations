<script lang="ts">
import { PANEL_ORIGIN } from '../panel-origin';
	// Usage dashboard for the New Chat screen: a GitHub-style calendar of the last 90 days in black/white, coloured by requests per day (the one unit all three providers share), with the per-provider split beside it. Data comes from /api/usage-history (daily rollup, recorded per request, backfilled where timestamps existed). The card is the calendar and nothing else.
	// Layout follows the card's own width, not the window's: the same component renders in a 64rem overlay and in the 20rem phone drawer, and a viewport breakpoint gets one wrong. So the card is a container query root, the calendar stretches to what is left of its column, and the two-column split happens only once the card is wide enough.
	const DAYS = 90;
	const WEEKDAY_LABELS = ['Mon', '', 'Wed', '', 'Fri', '', 'Sun'];
	const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

	interface DayBucket {
		cost: number;
		requests: number;
		tokens: number;
	}
	interface Day {
		date: string;
		providers: Record<string, DayBucket>;
		total: number;
	}

	let days = $state<Day[]>([]);
	let error = $state('');
	let loaded = $state(false);

	const maxRequests = $derived(Math.max(1, ...days.map((d) => d.total)));
	const activeDays = $derived(days.filter((d) => d.total > 0).length);
	const totalRequests = $derived(days.reduce((sum, d) => sum + d.total, 0));

	/** Intensity 0-4, GitHub-style: empty, then quarters of the busiest day. */
	function level(count: number): number {
		if (count <= 0) return 0;

		const ratio = count / maxRequests;

		if (ratio > 0.75) return 4;
		if (ratio > 0.5) return 3;
		if (ratio > 0.25) return 2;

		return 1;
	}

	// Monochrome scale: GitHub's five steps without the green. The empty day is a hair above the card, then four steps of the foreground colour (a token, not black/white literals, so it works in light and dark). The empty step has a hairline ring as well as a tint: over the blurred wallpaper a 5% tint alone reads as a hole.
	const LEVEL_CLASS = [
		'bg-foreground/[0.06] ring-1 ring-inset ring-foreground/[0.07]',
		'bg-foreground/25',
		'bg-foreground/45',
		'bg-foreground/65',
		'bg-foreground/90'
	];

	/** Columns of seven days, weeks left to right, Monday first like GitHub. */
	const weeks = $derived.by(() => {
		const columns: { day: Day | null; label: string }[][] = [];

		if (days.length === 0) return columns;

		// Monday = 0 ... Sunday = 6
		const firstWeekday = (new Date(`${days[0].date}T12:00:00`).getDay() + 6) % 7;
		let column: { day: Day | null; label: string }[] = Array.from(
			{ length: firstWeekday },
			() => ({ day: null, label: '' })
		);

		for (const day of days) {
			// the month label rides on the first column whose week contains the 1st
			column.push({ day, label: '' });

			if (column.length === 7) {
				columns.push(column);
				column = [];
			}
		}

		if (column.length > 0) {
			while (column.length < 7) column.push({ day: null, label: '' });
			columns.push(column);
		}

		// month label above the first week of each month
		let previousMonth = '';
		for (const week of columns) {
			const first = week.find((cell) => cell.day)?.day;

			if (!first) continue;

			const month = MONTHS[new Date(`${first.date}T12:00:00`).getMonth()];

			if (month !== previousMonth) {
				week[0] = { ...week[0], label: month };
				previousMonth = month;
			}
		}

		return columns;
	});

	/** The calendar as one grid: a weekday gutter column, then one column per week, so the month row, weekday labels and day cells share tracks and line up by construction (the old flex version drifted when the width changed). */
	const CALENDAR_COLUMNS = $derived(`1.25rem repeat(${weeks.length}, minmax(0, 1fr))`);

	/** Per-provider totals for the window, busiest first, with a share bar. */
	const perProvider = $derived.by(() => {
		const sums = new Map<string, number>();

		for (const day of days) {
			for (const [name, bucket] of Object.entries(day.providers)) {
				sums.set(name, (sums.get(name) ?? 0) + bucket.requests);
			}
		}

		const total = [...sums.values()].reduce((a, b) => a + b, 0) || 1;

		return [...sums.entries()]
			.sort((a, b) => b[1] - a[1])
			.map(([name, count]) => ({ count, name, share: Math.round((count / total) * 100) }));
	});

	// Provider share bar, also monochrome: three steps of grey so the split is
	// still readable without colour carrying the meaning.
	const PROVIDER_BAR: Record<string, string> = {
		nim: 'bg-foreground/90',
		opencode: 'bg-foreground/60',
		openrouter: 'bg-foreground/35',
		zai: 'bg-foreground/18'
	};

	/** Fallback for a provider nobody has assigned a step to. */
	const PROVIDER_BAR_FALLBACK = 'bg-muted-foreground';

	function barClass(name: string): string {
		return PROVIDER_BAR[name] ?? PROVIDER_BAR_FALLBACK;
	}

	const firstDay = $derived(days.find((d) => d.total > 0)?.date ?? null);
	const lastDate = $derived(days.length > 0 ? days[days.length - 1].date : '');

	function dayTitle(day: Day): string {
		const parts = Object.entries(day.providers).map(
			([name, bucket]) => `${name} ${bucket.requests}`
		);

		return `${day.date} - ${day.total} request${day.total === 1 ? '' : 's'}${parts.length ? ` (${parts.join(', ')})` : ''}`;
	}

	/** 1,325 rather than 1325: these are the card's headline numbers. */
	function count(value: number): string {
		return value.toLocaleString('en-US');
	}

	async function load(): Promise<void> {
		try {
			const history = await fetch(`${PANEL_ORIGIN}/api/usage-history?days=${DAYS}`, {
				signal: AbortSignal.timeout(8000)
			});

			if (!history.ok) throw new Error(`HTTP ${history.status}`);

			days = ((await history.json()) as { days: Day[] }).days;
			error = '';
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		} finally {
			loaded = true;
		}
	}

	$effect(() => {
		void load();

		const timer = setInterval(() => void load(), 60000);

		return () => clearInterval(timer);
	});
</script>

<div
	class="@container border-border bg-background/95 supports-[backdrop-filter]:bg-background/90 pointer-events-auto mx-auto w-full max-w-[42rem] rounded-2xl border shadow-xl backdrop-blur-xl"
>
	<header class="border-border/60 flex items-baseline justify-between gap-3 border-b px-4 py-2.5">
		<h2 class="text-sm font-semibold tracking-tight">Usage</h2>
		<p class="text-muted-foreground truncate text-xs">
			requests per day - last {DAYS} days
		</p>
	</header>

	{#if error}
		<p class="text-muted-foreground px-4 py-3 text-xs">
			Panel backend unreachable ({error}) - the dashboard needs it running.
		</p>
	{:else if !loaded}
		<p class="text-muted-foreground px-4 py-3 text-xs">Loading...</p>
	{:else}
		<!-- One column until the card can actually afford two: @xl is 36rem of
		     CARD, so the phone drawer keeps the stacked layout no matter how wide
		     the window is, and the overlay only splits when there is room. -->
		<div class="flex flex-col gap-3 p-4 @xl:flex-row @xl:gap-5">
			<!-- calendar: stretches with the card up to the width where a day cell
			     would outgrow the card's own type scale, then stops and leaves the
			     rest of the room to the numbers beside it -->
			<div class="max-w-[22rem] min-w-0 flex-1">
				<div
					class="grid items-center gap-x-1 gap-y-[3px]"
					style="grid-template-columns: {CALENDAR_COLUMNS}"
					role="img"
					aria-label="Requests per day over the last {DAYS} days, {activeDays} of them active"
				>
					<!-- month row: first track is the gutter, so the labels sit
					     exactly over the weeks they name -->
					<span></span>
					{#each weeks as week, weekIndex (weekIndex)}
						<span class="text-muted-foreground/70 overflow-visible pr-1 text-[10px] leading-none whitespace-nowrap">
							{week[0].label}
						</span>
					{/each}

					{#each WEEKDAY_LABELS as label, weekdayIndex (weekdayIndex)}
						<span class="text-muted-foreground/70 pr-1 text-[10px] leading-none">{label}</span>

						{#each weeks as week, weekIndex (weekIndex)}
							{@const cell = week[weekdayIndex]}

							{#if cell.day}
								<div
									class="aspect-square w-full rounded-[3px] transition-[box-shadow,transform] duration-150 hover:scale-110 hover:ring-1 hover:ring-foreground/50 {LEVEL_CLASS[
										level(cell.day.total)
									]} {cell.day.date === lastDate ? 'ring-1 ring-foreground/40' : ''}"
									title={dayTitle(cell.day)}
								></div>
							{:else}
								<div class="aspect-square w-full"></div>
							{/if}
						{/each}
					{/each}
				</div>

				<div class="text-muted-foreground mt-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px]">
					<span class="flex items-center gap-1">
						Less
						{#each LEVEL_CLASS as cls (cls)}
							<span class="h-2.5 w-2.5 rounded-[2px] {cls}"></span>
						{/each}
						More
					</span>

					{#if firstDay}
						<span class="text-muted-foreground/70">
							{activeDays} active day{activeDays === 1 ? '' : 's'} since {firstDay}
						</span>
					{:else}
						<span class="text-muted-foreground/70">no usage recorded in this window yet</span>
					{/if}
				</div>
			</div>

			<!-- per-provider split: the only figure kept beside the calendar. The
			     allowance lines and the per-model link that used to sit here were
			     removed on request - the calendar is the dashboard. -->
			<div class="border-border/60 flex min-w-[9rem] flex-1 flex-col gap-3 @xl:max-w-[15rem] @xl:border-l @xl:pl-5">
				<div>
					<p class="text-2xl leading-none font-semibold tabular-nums">{count(totalRequests)}</p>
					<p class="text-muted-foreground mt-1 text-xs">requests in this window</p>
				</div>

				{#if perProvider.length > 0}
					<div class="flex flex-col gap-2">
						<div class="bg-foreground/10 flex h-2 overflow-hidden rounded-full">
							{#each perProvider as provider (provider.name)}
								<div class="h-full {barClass(provider.name)}" style="width: {provider.share}%"></div>
							{/each}
						</div>

						<!-- one row per provider, numbers in their own columns so the
						     list reads as a table instead of a wrapped sentence -->
						<div class="flex flex-col gap-1">
							{#each perProvider as provider (provider.name)}
								<div class="flex items-center gap-2 text-[11px]">
									<span class="h-2 w-2 shrink-0 rounded-full {barClass(provider.name)}"></span>
									<span class="text-muted-foreground min-w-0 truncate">{provider.name}</span>
									<span class="ml-auto tabular-nums">{count(provider.count)}</span>
									<span class="text-muted-foreground/70 w-8 text-right tabular-nums">
										{provider.share}%
									</span>
								</div>
							{/each}
						</div>
					</div>

					<dl class="text-muted-foreground/70 mt-auto flex flex-col gap-0.5 text-[11px]">
						<div class="flex items-baseline justify-between gap-3">
							<dt>Active days</dt>
							<dd class="text-foreground/80 tabular-nums">{activeDays}</dd>
						</div>
						<div class="flex items-baseline justify-between gap-3">
							<dt>Busiest day</dt>
							<dd class="text-foreground/80 tabular-nums">{count(maxRequests)}</dd>
						</div>
					</dl>
				{/if}
			</div>
		</div>
	{/if}
</div>
