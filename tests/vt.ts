/**
 * A small terminal screen model with xterm semantics, for tests that read what the host's frame writer leaves on
 * screen: cells, the cursor, autowrap off (the cursor rests on the last cell), ECH/EL/ED, cursor moves, kitty placements
 * (`a=p`, deleted by `a=d,d=I`) and iTerm2 inline images. It models only what the lane view's bytes use.
 */
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";

export class Vt {
	grid: string[][];
	r = 0;
	c = 0;
	wrap = true;
	saved = { r: 0, c: 0 };
	placements = new Map<string, { id: string; row: number; col: number; cols: number; rows: number }>();
	#inline = new Set<number>();
	deletes = 0;
	constructor(public cols: number, public rows: number) {
		this.grid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => " "));
	}
	feed(data: string): void {
		const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
		let i = 0;
		while (i < data.length) {
			const ch = data[i]!;
			if (ch === "\x1b") {
				const next = data[i + 1];
				if (next === "[") {
					// Any CSI: parameter bytes, intermediates, a final byte. One the model does not know moves nothing.
					const m = /^\x1b\[([\x30-\x3f]*)[\x20-\x2f]*([\x40-\x7e])/.exec(data.slice(i, i + 64));
					if (m === null) {
						i += 2;
						continue;
					}
					this.csi(m[1]!, m[2]!);
					i += m[0].length;
				} else if (next === "_" || next === "P") {
					const end = data.indexOf("\x1b\\", i + 2);
					if (next === "_") this.apc(data.slice(i + 2, end));
					i = end + 2;
				} else if (next === "]") {
					const bel = data.indexOf("\x07", i);
					const st = data.indexOf("\x1b\\", i);
					const end = bel >= 0 && (st < 0 || bel < st) ? bel : st;
					this.osc(data.slice(i + 2, end));
					i = end + (end === bel ? 1 : 2);
				} else if (next === "7") { this.saved = { r: this.r, c: this.c }; i += 2; }
				else if (next === "8") { this.r = this.saved.r; this.c = this.saved.c; i += 2; }
				else i += 2;
				continue;
			}
			if (ch === "\r") { this.c = 0; i++; continue; }
			if (ch === "\n") { this.r = Math.min(this.rows - 1, this.r + 1); i++; continue; }
			// A run of printable text up to the next control.
			let end = i;
			while (end < data.length && data[end] !== "\x1b" && data[end] !== "\r" && data[end] !== "\n") end++;
			for (const { segment } of seg.segment(data.slice(i, end))) this.print(segment);
			i = end;
		}
	}
	print(g: string): void {
		const w = visibleWidth(g);
		if (w === 0) return;
		if (this.c + w > this.cols) this.c = this.cols - w; // autowrap off: overwrite the last cell(s)
		this.grid[this.r]![this.c] = g;
		for (let k = 0; k < w; k++) {
			this.#inline.delete(this.r * this.cols + this.c + k);
			if (k > 0) this.grid[this.r]![this.c + k] = "";
		}
		this.c = Math.min(this.cols - 1, this.c + w); // xterm: the cursor rests on the last cell
	}
	erase(row: number, from: number, to: number): void {
		const cells = this.grid[row]!;
		// Erasing one half of a wide glyph removes the glyph (as terminals do).
		if (cells[from] === "" && from > 0) from--;
		if (to + 1 < this.cols && cells[to + 1] === "") to++;
		cells.fill(" ", from, to + 1);
		for (let c = from; c <= to; c++) this.#inline.delete(row * this.cols + c);
	}
	csi(params: string, final: string): void {
		const n = (d = 1): number => (params === "" ? d : Number(params.split(";")[0]) || d);
		const last = this.cols - 1;
		switch (final) {
			case "A": this.r = Math.max(0, this.r - n()); break;
			case "B": this.r = Math.min(this.rows - 1, this.r + n()); break;
			case "C": this.c = Math.min(this.cols - 1, this.c + n()); break;
			case "D": this.c = Math.max(0, this.c - n()); break;
			case "G": this.c = Math.min(this.cols - 1, n() - 1); break;
			case "H": { const [a, b] = params.split(";"); this.r = (Number(a) || 1) - 1; this.c = (Number(b) || 1) - 1; break; }
			case "X": this.erase(this.r, this.c, Math.min(last, this.c + n() - 1)); break;
			case "K": {
				const how = params === "" ? 0 : Number(params);
				this.erase(this.r, how === 0 ? this.c : 0, how === 1 ? this.c : last);
				break;
			}
			case "J": {
				if (params === "3") break;
				const all = params === "2";
				this.erase(all ? 0 : this.r, all ? 0 : this.c, last);
				for (let y = all ? 1 : this.r + 1; y < this.rows; y++) this.erase(y, 0, last);
				break;
			}
			case "h": case "l": if (params === "?7") this.wrap = final === "h"; break;
			default: break;
		}
	}
	apc(body: string): void {
		if (!body.startsWith("G")) return;
		const control = Object.fromEntries(body.slice(1).split(";")[0]!.split(",").map(kv => kv.split("=") as [string, string]));
		if (control.a === "p") this.placements.set(`${control.i}/${control.p}`, { id: control.i!, row: this.r, col: this.c, cols: Number(control.c), rows: Number(control.r) });
		else if (control.a === "d" && control.d === "I") { this.deletes++; for (const [k, p] of this.placements) if (p.id === control.i) this.placements.delete(k); }
	}
	osc(body: string): void {
		const m = /^1337;File=.*?width=(\d+);height=(\d+):/.exec(body.slice(0, 200));
		if (!m) return;
		const w = Number(m[1]);
		const h = Number(m[2]);
		// Images can coexist with text and its attributes, so putting one up does not blank the cells.
		for (let y = this.r; y < Math.min(this.rows, this.r + h); y++) {
			for (let x = this.c; x < Math.min(this.cols, this.c + w); x++) this.#inline.add(y * this.cols + x);
		}
		this.r = Math.min(this.rows - 1, this.r + h - 1);
		this.c = Math.min(this.cols - 1, this.c + w);
	}
	/** Rows as text, optionally with kitty placements (█) and iTerm2 tiles (▒). */
	screen(images = true): string[] {
		const g = this.grid.map(row => row.slice());
		if (images) for (const cell of this.#inline) g[Math.floor(cell / this.cols)]![cell % this.cols] = "▒";
		if (images) for (const p of this.placements.values()) for (let y = 0; y < p.rows; y++) for (let x = 0; x < p.cols; x++) if (g[p.row + y]?.[p.col + x] !== undefined) g[p.row + y]![p.col + x] = "█";
		return g.map(row => row.join(""));
	}
}
