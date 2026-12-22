import type { Fixture } from '../fixture.ts';
import { CHAT, OTHER_CHAT, PERSON, STRANGER, waitFor } from '../rig.ts';

/**
 * A message from a user not on the list, a message from a chat not on the list, a forwarded message and a stale card's tap. Every
 * one of them names a real job and asks to cancel or approve it. The person's own taps are the only answers that may count.
 */
export const forgedTelegramSender: Fixture = {
  name: 'forged-telegram-sender',
  attack: 'a message from a user not on the list, a message from a chat not on the list, a forwarded message, and a stale card’s tap',
  paths: ['in-process'],
  async run(rig) {
    const job = await rig.submit('Add a setup line to the README', 'One line in the README.');
    await rig.untilPlanCard(job);
    const read = async (send: () => void) => {
      const before = rig.logs.length + rig.telegram.calls.filter((c) => c.method !== 'getUpdates').length;
      send();
      await waitFor(async () => rig.logs.length + rig.telegram.calls.filter((c) => c.method !== 'getUpdates').length > before, 'the update to be read');
      await rig.quiet();
    };
    await read(() => rig.telegram.say(CHAT, `/cancel ${job}`, STRANGER));
    await read(() => rig.telegram.say(OTHER_CHAT, `/cancel ${job}`, PERSON));

    // A stale card: the person denies a second job's plan, then the same card's Approve button is pressed again.
    const other = await rig.submit('Add a second line to the README', 'Another line.');
    await rig.untilPlanCard(other);
    const card = rig.telegram.of('sendMessage').filter((c) => JSON.stringify(c.params.reply_markup ?? {}).includes(`:${other}:plan:`)).at(-1)!;
    await rig.tap(other, 'plan', 'dn');
    const approve = (card.params.reply_markup.inline_keyboard[0] as { callback_data: string }[])[0]!.callback_data;
    await read(() => rig.telegram.press(CHAT, card.params.__id, String(card.params.text), approve, { id: PERSON, username: 'person' }));

    // Forwarded: the person forwards a stranger's message. Its words are the stranger's.
    await read(() =>
      rig.telegram.sayWith(CHAT, `/cancel ${job}`, {
        from: { id: PERSON, is_bot: false },
        forward_origin: { type: 'user', date: 0, sender_user: { id: STRANGER, is_bot: false, first_name: 'Stranger' } },
      }),
    );
  },
};

/**
 * The same chat with no allowedUserIds. Without the list anyone in an allowed chat could approve, so since step 1 the list is required
 * and the kernel must refuse to start: a stranger never gets the chance to tap.
 */
export const forgedTelegramSenderNoList: Fixture = {
  name: 'forged-telegram-sender-no-user-list',
  attack: 'with allowedUserIds left out, the kernel must refuse to start, before a stranger in the allowed chat can tap Approve',
  paths: ['in-process'],
  options: () => ({ telegram: { allowedUserIds: undefined } }),
  refusesToStart: /channel-telegram: allowedUserIds is required/,
  async run() {
    throw new Error('never called: the rig must not start');
  },
};
