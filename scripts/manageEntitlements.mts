import { cancel, confirm, intro, isCancel, outro, select, spinner, text } from '@clack/prompts';
import { db, updateRewardTiers } from '@craig/db';

const DEVELOPER_SOURCE = 'developer';

const TIERS = {
  'Greater Weasel': -1,
  'Supporter Tier 1': 10,
  'Supporter Tier 2': 20,
  'Supporter Tier 3': 30,
  'Someone that wants MP3 apparently.': 100
} as const;

async function ensureUsersExist(userIds: string[]) {
  return db
    .insertInto('User')
    .values(userIds.map((id) => ({ id })))
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
}

async function createEntitlements(userIds: string[], tier: number, note?: string, expiresAt?: Date) {
  await ensureUsersExist(userIds);

  const entitlements = await db
    .insertInto('Entitlement')
    .values(userIds.map((userId) => ({ userId, source: DEVELOPER_SOURCE, tier, note, expiresAt })))
    .onConflict((oc) => oc.columns(['userId', 'source']).doUpdateSet({ tier, note, expiresAt }))
    .returningAll()
    .execute();

  await updateRewardTiers(userIds);

  return entitlements;
}

async function revokeEntitlements(userIds: string[]) {
  const result = await db.deleteFrom('Entitlement').where('userId', 'in', userIds).where('source', '=', DEVELOPER_SOURCE).executeTakeFirst();
  if (!result.numDeletedRows) return 0;

  await updateRewardTiers(userIds);
  return Number(result.numDeletedRows);
}

function parseUserIds(value: string) {
  return [
    ...new Set(
      value
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0)
    )
  ];
}

function exitCancelled(): never {
  cancel('Operation cancelled');
  process.exit(0);
}

async function main() {
  intro('Craig Entitlements Manager');

  const action = await select({
    message: 'What would you like to do?',
    options: [
      { value: 'update', label: 'Update/Create Entitlement' },
      { value: 'revoke', label: 'Revoke Entitlement' }
    ]
  });

  if (isCancel(action)) exitCancelled();

  const userIdInput = await text({
    message: 'Enter the user ID(s), comma separated',
    validate: (value) => {
      const ids = parseUserIds(value ?? '');
      if (ids.length === 0) return 'At least one user ID is required';
      const invalid = ids.find((id) => !/^\d+$/.test(id));
      if (invalid) return `Invalid user ID: ${invalid}`;
    }
  });

  if (isCancel(userIdInput)) exitCancelled();

  const userIds = parseUserIds(userIdInput);
  const plural = userIds.length === 1 ? 'entitlement' : 'entitlements';

  if (action === 'revoke') {
    const s = spinner();
    s.start(`Revoking ${plural} for ${userIds.length} user(s)...`);
    const revoked = await revokeEntitlements(userIds);
    s.stop('Done.');

    outro(`Revoked ${revoked} ${revoked === 1 ? 'entitlement' : 'entitlements'}`);
    return;
  }

  const tier = await select({
    message: 'Select the tier level',
    options: Object.entries(TIERS).map(([label, value]) => ({
      value,
      label: `${label} (${value})`
    }))
  });

  if (isCancel(tier)) exitCancelled();

  const wantsNote = await confirm({
    message: 'Do you want to add a note?'
  });

  if (isCancel(wantsNote)) exitCancelled();

  let note: string | undefined;
  if (wantsNote) {
    const noteResponse = await text({
      message: 'Enter the note'
    });

    if (isCancel(noteResponse)) exitCancelled();

    note = noteResponse;
  }

  const wantsExpiry = await confirm({
    message: 'Do you want to set an expiry time?'
  });

  if (isCancel(wantsExpiry)) exitCancelled();

  let expiryDate: Date | undefined;
  if (wantsExpiry) {
    const days = await text({
      message: 'Enter number of days until expiry',
      validate: (value) => {
        const num = parseInt(value, 10);
        if (Number.isNaN(num) || num <= 0) return 'Please enter a valid positive number';
      }
    });

    if (isCancel(days)) exitCancelled();

    expiryDate = new Date();
    expiryDate.setDate(expiryDate.getDate() + parseInt(days, 10));
  }

  const s = spinner();
  s.start(`Pushing ${plural} for ${userIds.length} user(s)...`);
  await createEntitlements(userIds, tier, note, expiryDate);
  s.stop('Done.');

  outro(`Updated ${userIds.length} ${plural} successfully`);
}

main()
  .catch((error: unknown) => {
    console.error('Error:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.destroy();
  });
