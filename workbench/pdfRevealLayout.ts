type Box = { x: number; y: number; width: number; height: number };
type Point = { x: number; y: number };

const right = (box: Box) => box.x + box.width;
const bottom = (box: Box) => box.y + box.height;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
export function overlap(a: Box, b: Box): number {
	return Math.max(0, Math.min(right(a), right(b)) - Math.max(a.x, b.x)) *
		Math.max(0, Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y));
}

// An unobstructed placement closest to the original must touch either a
// viewport edge, an obstacle edge, or the original coordinate on each axis.
function candidates(box: Box, min: Point, max: Point, obstacles: Box[], gap: number): Box[] {
	const xs = [box.x, min.x, max.x];
	const ys = [box.y, min.y, max.y];
	for (const obstacle of obstacles) {
		xs.push(Math.floor(obstacle.x - box.width - gap), Math.ceil(right(obstacle) + gap));
		ys.push(Math.floor(obstacle.y - box.height - gap), Math.ceil(bottom(obstacle) + gap));
	}
	const positions = [];
	for (const x of new Set(xs.map(value => clamp(value, min.x, max.x)))) {
		for (const y of new Set(ys.map(value => clamp(value, min.y, max.y)))) {
			positions.push({ ...box, x, y });
		}
	}
	return positions;
}

export function placeWindow(box: Box, areas: Box[], target: Box | undefined, others: Box[]): Box {
	const blocked = target ? [target, ...others] : others;
	const distance = (p: Box) => Math.hypot(p.x - box.x, p.y - box.y);
	const covered = (p: Box) => others.reduce((sum, obstacle) => sum + overlap(p, obstacle), 0);
	const options = areas.flatMap(area => {
		if (area.width < box.width || area.height < box.height) return [];
		return candidates(box, area, { x: right(area) - box.width, y: bottom(area) - box.height }, blocked, 4);
	});
	return options.sort((a, b) => (target ? overlap(a, target) - overlap(b, target) : 0) ||
		covered(a) - covered(b) || distance(a) - distance(b))[0] ?? box;
}

// All coordinates are screen DIPs. Range is the available camera travel,
// so the fragment moves in the opposite direction to the scroll offset.
export function placeFragment(box: Box, view: Box, range: Box, fixed: Box[], movable: Box[]): Box {
	// Allow for device-pixel snapping when arriving at a clipped edge.
	// The inset never moves a fragment that is already inside the viewport.
	const inset = 2;
	const clippedX = box.x < view.x || right(box) > right(view);
	const clippedY = box.y < view.y || bottom(box) > bottom(view);
	if (clippedX && box.width + 2 * inset <= view.width) {
		view = { ...view, x: view.x + inset, width: view.width - 2 * inset };
	}
	if (clippedY && box.height + 2 * inset <= view.height) {
		view = { ...view, y: view.y + inset, height: view.height - 2 * inset };
	}
	const min = {
		x: Math.max(box.x - right(range), Math.min(view.x, right(view) - box.width)),
		y: Math.max(box.y - bottom(range), Math.min(view.y, bottom(view) - box.height)),
	};
	const max = {
		x: Math.min(box.x - range.x, Math.max(view.x, right(view) - box.width)),
		y: Math.min(box.y - range.y, Math.max(view.y, bottom(view) - box.height)),
	};
	// If even the viewport edge is unreachable, use the actual scroll limit.
	min.x = clamp(min.x, box.x - right(range), box.x - range.x);
	min.y = clamp(min.y, box.y - bottom(range), box.y - range.y);
	max.x = Math.max(min.x, max.x);
	max.y = Math.max(min.y, max.y);
	const obstacles = [...fixed, ...movable];
	const nearest = { ...box, x: clamp(box.x, min.x, max.x), y: clamp(box.y, min.y, max.y) };
	if (!obstacles.some(o => overlap(nearest, o))) return nearest;
	const cost = (p: Box, blockers: Box[]) => blockers.reduce((sum, o) => sum + overlap(p, o), 0);
	const positions = candidates(box, min, max, obstacles, 2);
	// Prefer a vertical scroll. Only pan sideways if vertically unreachable.
	const compare = (a: Box, b: Box) => Math.abs(a.x - box.x) - Math.abs(b.x - box.x) ||
		Math.abs(a.y - box.y) - Math.abs(b.y - box.y);
	const clear = positions.filter(p => !cost(p, obstacles)).sort(compare);
	if (clear.length) return clear[0];
	// A window under the pointer is fixed. Leave other windows to the last resort.
	return positions.sort((a, b) => cost(a, fixed) - cost(b, fixed) || compare(a, b))[0];
}
