// Contract prices can have more than two decimal places. Round once per line.
export function rowTotal(quantity, price) {
  const places = value => value.split('.')[1]?.length ?? 0;
  const scale = 10n ** BigInt(places(quantity) + places(price));
  const product = BigInt(quantity.replace('.', '')) * BigInt(price.replace('.', ''));
  return Number((100n * product + scale / 2n) / scale);
}

function priceText(price) {
  const [whole, fraction = ''] = price.split('.');
  return whole + '.' + fraction.padEnd(2, '0');
}

export function contractLineNotes(contracts) {
  const lines = [];
  for (const { number, totalCents, rows } of contracts) {
    if (!rows?.length || !Number.isSafeInteger(totalCents) || totalCents < 0) return '';
    if (contracts.length > 1) {
      if (!number) return '';
      lines.push(`合同 ${number}`);
    }
    let sum = 0;
    for (const { code, name, unit, quantity, price, taxIncluded, amountCents } of rows) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/u.test(code || '') ||
          !/^[\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z0-9]{0,9}$/u.test(unit || '') ||
          ![quantity, price].every(value => typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) ||
          !Number.isSafeInteger(amountCents) || rowTotal(quantity, price) !== amountCents) return '';
      sum += amountCents;
      const amount = Math.trunc(amountCents / 100) + '.' + String(amountCents % 100).padStart(2, '0');
      lines.push(`${code}${name ? '（' + name + '）' : ''} ${quantity}${unit}，${taxIncluded ? '含税' : ''}单价${priceText(price)}元/${unit}，金额${amount}元。`);
    }
    if (sum !== totalCents) return '';
  }
  return lines.join('\n');
}
