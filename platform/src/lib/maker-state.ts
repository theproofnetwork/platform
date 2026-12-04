/**
 * What the market maker is doing with its book, in words (issue #219, `specs/market-maker.md` 7.1): the maker can step
 * back from the levels near the price when people's resting orders give the depth, and come back when they do not.
 * This is the wording the pages show, apart from the components so that it is tested. It is a state the server
 * reports (`GET /markets/{id}/book`): nothing here decides it.
 *
 * - `quoting`: every level is posted.
 * - `stepped_back`: the maker has taken back its levels near the price that nobody had traded, because orders that
 *   have rested for a while give the depth there. Levels it has traded and the ends of the book stay.
 * - `returning`: that depth dropped and the maker is offering its levels again.
 *
 * `mode`, the admin's switch (`off` or `auto`), is not public: when it is known the reason says so.
 */

export type FadeMode = 'off' | 'auto';
export type MakerPhase = 'quoting' | 'stepped_back' | 'returning';

export interface MakerStateInfo {
  mode?: FadeMode;
  phase: MakerPhase;
  /** How many levels the maker has taken back now. */
  withdrawn: number;
}

export interface MakerStateText {
  /** One short sentence. */
  text: string;
  /** How it is drawn: `ok` the usual state, `quiet` the maker is out, `busy` it is coming back. */
  tone: 'ok' | 'quiet' | 'busy';
  /** Plain words for why, for a tooltip or a line under it. */
  reason: string;
}

const levels = (n: number): string => `${n} level${n === 1 ? '' : 's'}`;

export function describeMaker(state: MakerStateInfo): MakerStateText {
  switch (state.phase) {
    case 'stepped_back':
      return {
        text: state.withdrawn > 0 ? `Maker has stepped back (${levels(state.withdrawn)})` : 'Maker has stepped back',
        tone: 'quiet',
        reason:
          'Orders that have rested for a while now give the depth near the price, so the maker took back its levels there that nobody had traded. Levels it has traded and the ends of the book stay.',
      };
    case 'returning':
      return {
        text: 'Maker is coming back',
        tone: 'busy',
        reason:
          'The depth from people’s orders near the price dropped, so the maker offers its levels there again. Where taking them back at the old prices would cost too much, it offers them around today’s price. It steps back only after the depth has held for a while, so it does not flip back and forth.',
      };
    default:
      return {
        text: 'Maker quotes the whole book',
        tone: 'ok',
        reason:
          state.mode === 'off'
            ? 'Fading is off: the maker keeps every level posted, whatever people’s orders do.'
            : 'The maker keeps every level posted until people’s orders give enough depth near the price. Then it steps back there.',
      };
  }
}
