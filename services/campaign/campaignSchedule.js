import { ctaButton, secondaryLink } from './campaignCore.js';

const ZONES = {
  bc: 'America/Vancouver',
  yt: 'America/Vancouver',
  yukon: 'America/Vancouver',
  ab: 'America/Edmonton',
  alberta: 'America/Edmonton',
  nt: 'America/Edmonton',
  sk: 'America/Regina',
  saskatchewan: 'America/Regina',
  mb: 'America/Winnipeg',
  manitoba: 'America/Winnipeg',
  on: 'America/Toronto',
  ontario: 'America/Toronto',
  qc: 'America/Toronto',
  quebec: 'America/Toronto',
  nb: 'America/Halifax',
  ns: 'America/Halifax',
  pe: 'America/Halifax',
  nl: 'America/St_Johns',
  newfoundland: 'America/St_Johns',
};

export function zoneForRegionKnown(region) {
  const raw = String(region || '').trim().toLowerCase();
  if (!raw) return '';
  if (ZONES[raw]) return ZONES[raw];
  const hit = Object.keys(ZONES).find((key) => (key.length > 2 ? raw.includes(key) : new RegExp(`\\b${key}\\b`).test(raw)));
  return hit ? ZONES[hit] : '';
}

const NANP_ZONES = {
  'America/St_Johns': '709 879',
  'America/Halifax': '902 782 506',
  'America/Puerto_Rico': '787 939 340',
  'America/Toronto': '226 249 289 343 365 382 416 437 519 548 613 647 683 705 742 753 807 905 942 263 367 468 474 428 584 387 460 418 581 819 873 450 579 354 438 514 367 263 418 581 819 873 234 283 326 330 380 419 436 440 513 567 614 740 937 216 220 234 272 412 445 484 570 582 610 717 724 814 835 878 215 223 267 272 412 215 267 445 484 610 835 302 202 771 240 301 410 443 667 227 276 434 540 571 703 757 804 826 304 681 229 404 470 478 678 706 762 770 912 943 239 305 321 352 386 407 448 561 645 656 689 727 754 772 786 813 863 904 941 954 803 839 843 854 864 252 336 704 743 828 910 919 980 984 502 606 859 317 463 574 765 812 930 231 248 269 313 517 586 616 734 810 906 989 423 865 929 332 212 315 329 347 516 518 585 607 631 646 680 716 718 838 845 914 917 934 201 551 609 640 732 848 856 862 908 973 802 603 207 413 508 617 774 781 857 339 351 978 401 203 475 860 959',
  'America/Winnipeg': '204 431 217 224 309 312 331 447 464 618 630 708 730 773 779 815 847 872 219 260 270 364 205 251 256 334 659 938 601 662 769 228 318 337 504 985 225 316 620 785 913 402 531 308 515 319 563 641 712 417 573 636 660 816 314 218 320 507 612 651 763 952 701 605 405 539 572 580 918 479 501 870 214 254 281 325 346 361 409 430 432 469 512 682 713 726 737 806 817 830 832 903 936 940 956 972 979 210 726 615 629 731 901 931',
  'America/Regina': '306 639',
  'America/Edmonton': '368 403 587 780 825 303 719 720 970 208 986 406 505 575 915 385 435 801',
  'America/Phoenix': '480 520 602 623 928',
  'America/Vancouver': '236 250 257 604 672 778 907 209 213 279 310 323 341 350 408 415 424 442 510 530 559 562 619 626 628 650 657 661 669 707 714 747 760 805 818 820 831 840 858 909 916 925 949 951 702 725 775 206 253 360 425 509 564 503 541 458 971',
  'Pacific/Honolulu': '808',
};

const NANP_AREA_ZONE = new Map(Object.entries(NANP_ZONES).flatMap(([zone, codes]) => codes.split(' ').map((code) => [code, zone])));

const COUNTRY_CODE_ZONES = [
  ['1242', 'America/Nassau'],
  ['1246', 'America/Barbados'],
  ['1264', 'America/Anguilla'],
  ['1268', 'America/Antigua'],
  ['1284', 'America/Tortola'],
  ['1340', 'America/St_Thomas'],
  ['1345', 'America/Cayman'],
  ['1441', 'Atlantic/Bermuda'],
  ['1473', 'America/Grenada'],
  ['1649', 'America/Grand_Turk'],
  ['1664', 'America/Montserrat'],
  ['1670', 'Pacific/Saipan'],
  ['1671', 'Pacific/Guam'],
  ['1684', 'Pacific/Pago_Pago'],
  ['1721', 'America/Lower_Princes'],
  ['1758', 'America/St_Lucia'],
  ['1767', 'America/Dominica'],
  ['1784', 'America/St_Vincent'],
  ['1809', 'America/Santo_Domingo'],
  ['1829', 'America/Santo_Domingo'],
  ['1849', 'America/Santo_Domingo'],
  ['1868', 'America/Port_of_Spain'],
  ['1869', 'America/St_Kitts'],
  ['1876', 'America/Jamaica'],
  ['1658', 'America/Jamaica'],
  ['20', 'Africa/Cairo'],
  ['27', 'Africa/Johannesburg'],
  ['30', 'Europe/Athens'],
  ['31', 'Europe/Amsterdam'],
  ['32', 'Europe/Brussels'],
  ['33', 'Europe/Paris'],
  ['34', 'Europe/Madrid'],
  ['36', 'Europe/Budapest'],
  ['39', 'Europe/Rome'],
  ['40', 'Europe/Bucharest'],
  ['41', 'Europe/Zurich'],
  ['43', 'Europe/Vienna'],
  ['44', 'Europe/London'],
  ['45', 'Europe/Copenhagen'],
  ['46', 'Europe/Stockholm'],
  ['47', 'Europe/Oslo'],
  ['48', 'Europe/Warsaw'],
  ['49', 'Europe/Berlin'],
  ['51', 'America/Lima'],
  ['52', 'America/Mexico_City'],
  ['53', 'America/Havana'],
  ['54', 'America/Argentina/Buenos_Aires'],
  ['55', 'America/Sao_Paulo'],
  ['56', 'America/Santiago'],
  ['57', 'America/Bogota'],
  ['58', 'America/Caracas'],
  ['60', 'Asia/Kuala_Lumpur'],
  ['61', 'Australia/Sydney'],
  ['62', 'Asia/Jakarta'],
  ['63', 'Asia/Manila'],
  ['64', 'Pacific/Auckland'],
  ['65', 'Asia/Singapore'],
  ['66', 'Asia/Bangkok'],
  ['81', 'Asia/Tokyo'],
  ['82', 'Asia/Seoul'],
  ['84', 'Asia/Ho_Chi_Minh'],
  ['86', 'Asia/Shanghai'],
  ['90', 'Europe/Istanbul'],
  ['91', 'Asia/Kolkata'],
  ['92', 'Asia/Karachi'],
  ['93', 'Asia/Kabul'],
  ['94', 'Asia/Colombo'],
  ['95', 'Asia/Yangon'],
  ['98', 'Asia/Tehran'],
  ['212', 'Africa/Casablanca'],
  ['213', 'Africa/Algiers'],
  ['216', 'Africa/Tunis'],
  ['218', 'Africa/Tripoli'],
  ['220', 'Africa/Banjul'],
  ['233', 'Africa/Accra'],
  ['234', 'Africa/Lagos'],
  ['251', 'Africa/Addis_Ababa'],
  ['254', 'Africa/Nairobi'],
  ['255', 'Africa/Dar_es_Salaam'],
  ['256', 'Africa/Kampala'],
  ['260', 'Africa/Lusaka'],
  ['263', 'Africa/Harare'],
  ['351', 'Europe/Lisbon'],
  ['352', 'Europe/Luxembourg'],
  ['353', 'Europe/Dublin'],
  ['354', 'Atlantic/Reykjavik'],
  ['356', 'Europe/Malta'],
  ['357', 'Asia/Nicosia'],
  ['358', 'Europe/Helsinki'],
  ['359', 'Europe/Sofia'],
  ['370', 'Europe/Vilnius'],
  ['371', 'Europe/Riga'],
  ['372', 'Europe/Tallinn'],
  ['380', 'Europe/Kyiv'],
  ['381', 'Europe/Belgrade'],
  ['385', 'Europe/Zagreb'],
  ['386', 'Europe/Ljubljana'],
  ['420', 'Europe/Prague'],
  ['421', 'Europe/Bratislava'],
  ['852', 'Asia/Hong_Kong'],
  ['853', 'Asia/Macau'],
  ['855', 'Asia/Phnom_Penh'],
  ['856', 'Asia/Vientiane'],
  ['880', 'Asia/Dhaka'],
  ['886', 'Asia/Taipei'],
  ['960', 'Indian/Maldives'],
  ['961', 'Asia/Beirut'],
  ['962', 'Asia/Amman'],
  ['964', 'Asia/Baghdad'],
  ['965', 'Asia/Kuwait'],
  ['966', 'Asia/Riyadh'],
  ['967', 'Asia/Aden'],
  ['968', 'Asia/Muscat'],
  ['970', 'Asia/Hebron'],
  ['971', 'Asia/Dubai'],
  ['972', 'Asia/Jerusalem'],
  ['973', 'Asia/Bahrain'],
  ['974', 'Asia/Qatar'],
  ['975', 'Asia/Thimphu'],
  ['976', 'Asia/Ulaanbaatar'],
  ['977', 'Asia/Kathmandu'],
  ['992', 'Asia/Dushanbe'],
  ['993', 'Asia/Ashgabat'],
  ['994', 'Asia/Baku'],
  ['995', 'Asia/Tbilisi'],
  ['996', 'Asia/Bishkek'],
  ['998', 'Asia/Tashkent'],
];

export function zoneForPhone(phone) {
  const raw = String(phone || '').trim();
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  let e164 = '';
  if (raw.startsWith('+')) e164 = digits;
  else if (digits.length === 10) e164 = '1' + digits;
  else if (digits.length === 11 && digits.startsWith('1')) e164 = digits;
  else if (digits.length === 11 && digits.startsWith('0')) e164 = '92' + digits.slice(1);
  else if (digits.startsWith('00')) e164 = digits.slice(2);
  else e164 = digits;
  if (e164.startsWith('1')) {
    if (e164.length !== 11) return '';
    return NANP_AREA_ZONE.get(e164.slice(1, 4)) || '';
  }
  for (const length of [3, 2]) {
    const hit = COUNTRY_CODE_ZONES.find(([code]) => code.length === length && e164.startsWith(code));
    if (hit) return hit[1];
  }
  return '';
}
export function zoneForRegion(region) {
  return zoneForRegionKnown(region) || 'America/Toronto';
}

function partsInZone(date, timeZone) {
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const weekday = formatted.find((part) => part.type === 'weekday')?.value || '';
  const hour = Number(formatted.find((part) => part.type === 'hour')?.value);
  return { weekday, hour };
}

export function nextWeekdayWindow(now = new Date(), timeZone = 'America/Toronto') {
  const start = new Date(now.getTime());
  for (let step = 0; step < 24 * 8; step += 1) {
    const at = new Date(start.getTime() + step * 60 * 60 * 1000);
    const { weekday, hour } = partsInZone(at, timeZone);
    const weekdayOk = weekday !== 'Sat' && weekday !== 'Sun';
    if (weekdayOk && hour >= 9 && hour < 17) return at;
  }
  return start;
}

export function dailyCapForRates({ sent = 0, delivered, bounced = 0, complained = 0, base = 50 } = {}) {
  const confirmed = delivered === undefined ? Number(sent) || 0 : Number(delivered) || 0;
  if (confirmed < 20) return base;
  const observed = delivered === undefined ? confirmed : confirmed + (Number(bounced) || 0);
  const bounceRate = (Number(bounced) || 0) / observed;
  const complaintRate = (Number(complained) || 0) / observed;
  if (bounceRate <= 0.02 && complaintRate <= 0.001) return Math.min(base * 2, 500);
  return base;
}

export function recoveryCopy(mark, firstName, link, freeLink) {
  const name = firstName || 'there';
  if (mark === '24h') {
    return {
      subject: 'Your Nesti membership is waiting. Save 20% with annual billing',
      html: `<p>Hi ${name},</p><p>Your membership is still waiting. Annual billing saves 20% and renews at that same amount.</p>${ctaButton(link, 'Continue my subscription')}`,
      text: `Continue my subscription: ${link}`,
    };
  }
  if (mark === '72h') {
    return {
      subject: 'Still deciding? Experience Nesti at your own pace',
      html: `<p>Hi ${name},</p><p>Take Nesti at your own pace. You can start a trial or create a free account.</p>${ctaButton(link, 'Start my trial')}${secondaryLink(freeLink, 'Create my free account')}`,
      text: `Start my trial: ${link}\nCreate my free account: ${freeLink}`,
    };
  }
  return {
    subject: "You're one step away from unlocking your Nesti membership",
    html: `<p>Hi ${name},</p><p>Your checkout is still open, and your plan is saved.</p>${ctaButton(link, 'Complete my subscription')}`,
    text: `Complete my subscription: ${link}`,
  };
}

export function canEnrollAddress({ suppressed = false, paid = false, existing = false, consented = true } = {}) {
  return Boolean(consented) && !suppressed && !paid && !existing;
}
