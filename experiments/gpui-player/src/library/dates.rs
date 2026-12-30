//! The desktop's three Intl date formats, using the caller's existing local date.
use crate::i18n::{Locale, format_locale};
use chrono::{Datelike, Timelike};

// Contextual month parts from Intl.DateTimeFormat(locale, {month: 'short',
// day: 'numeric', timeZone: 'UTC'}).formatToParts() for the 12 months of 2026.
// The medium date uses the same names, except where it uses a numeric month.
fn short_month(locale: Locale, month: u32) -> &'static str {
    let names = match locale {
        Locale::En => ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
        Locale::Tr => ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"],
        Locale::Ru => ["янв.", "февр.", "мар.", "апр.", "мая", "июн.", "июл.", "авг.", "сент.", "окт.", "нояб.", "дек."],
        Locale::Hi => ["जन॰", "फ़र॰", "मार्च", "अप्रैल", "मई", "जून", "जुल॰", "अग॰", "सित॰", "अक्टू॰", "नव॰", "दिस॰"],
        Locale::Th => ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."],
        Locale::Id => ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"],
        Locale::Fil => ["Ene", "Peb", "Mar", "Abr", "May", "Hun", "Hul", "Ago", "Set", "Okt", "Nob", "Dis"],
        Locale::Ms => ["Jan", "Feb", "Mac", "Apr", "Mei", "Jun", "Jul", "Ogo", "Sep", "Okt", "Nov", "Dis"],
        Locale::Es419 => ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sept", "oct", "nov", "dic"],
        Locale::PtBr => ["jan.", "fev.", "mar.", "abr.", "mai.", "jun.", "jul.", "ago.", "set.", "out.", "nov.", "dez."],
        _ => unreachable!("This locale formats its month numerically"),
    };
    names[month as usize - 1]
}

pub fn short(month: u32, day: u32) -> String {
    short_in(format_locale(), month, day)
}

pub fn short_saved(value: &str) -> Option<String> {
    saved_local_day(value).map(|(month, day)| short(month, day))
}

pub fn saved_local_day(value: &str) -> Option<(u32, u32)> {
    let local = chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|date| date.with_timezone(&chrono::Local))
        .or_else(|| {
            chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d")
                .ok()
                .and_then(|date| date.and_hms_opt(0, 0, 0))
                .map(|date| date.and_utc().with_timezone(&chrono::Local))
        })?;
    Some((local.month(), local.day()))
}

fn short_in(locale: Locale, month: u32, day: u32) -> String {
    use Locale::*;
    match locale {
        Ja | ZhCn | ZhTw => format!("{month}月{day}日"),
        Ko => format!("{month}월 {day}일"),
        Vi => format!("{day} thg {month}"),
        PtBr => format!("{day} de {}", short_month(locale, month)),
        En | Fil => format!("{} {day}", short_month(locale, month)),
        _ => format!("{day} {}", short_month(locale, month)),
    }
}

pub fn numeric(date: impl Datelike) -> String {
    numeric_in(format_locale(), date)
}

fn numeric_in(locale: Locale, date: impl Datelike) -> String {
    use Locale::*;
    let (year, month, day) = (date.year(), date.month(), date.day());
    match locale {
        En | Fil => format!("{month}/{day}/{year}"),
        Ja | ZhCn | ZhTw => format!("{year}/{month}/{day}"),
        Ko => format!("{year}. {month}. {day}."),
        PtBr => format!("{day:02}/{month:02}/{year}"),
        Ru | Tr => format!("{day:02}.{month:02}.{year}"),
        Th => format!("{day}/{month}/{}", year + 543),
        _ => format!("{day}/{month}/{year}"),
    }
}

pub fn medium_with_time(date: impl Datelike + Timelike) -> String {
    medium_with_time_in(format_locale(), date)
}

fn medium_with_time_in(locale: Locale, date: impl Datelike + Timelike) -> String {
    use Locale::*;
    let (year, month, day) = (date.year(), date.month(), date.day());
    let (hour, minute) = (date.hour(), date.minute());
    let (pm, twelve) = date.hour12();
    let short = || short_in(locale, month, day);
    match locale {
        En | Fil => {
            let period = if pm { "PM" } else { "AM" };
            format!("{}, {year}, {twelve}:{minute:02} {period}", short())
        }
        Es419 | Hi | Ms => {
            let periods = match locale {
                Es419 => ["a.m.", "p.m."],
                Hi => ["am", "pm"],
                _ => ["PG", "PTG"],
            };
            format!("{} {year}, {twelve}:{minute:02} {}", short(), periods[usize::from(pm)])
        }
        Id => format!("{} {year}, {hour:02}.{minute:02}", short()),
        Ja => format!("{year}/{month:02}/{day:02} {hour}:{minute:02}"),
        Ko => {
            let period = if pm { "오후" } else { "오전" };
            format!("{year}. {month}. {day}. {period} {twelve}:{minute:02}")
        }
        PtBr => format!("{} de {year}, {hour:02}:{minute:02}", short()),
        Ru => format!("{} {year} г., {hour:02}:{minute:02}", short()),
        Th => format!("{} {} {hour:02}:{minute:02}", short(), year + 543),
        Tr => format!("{} {year} {hour:02}:{minute:02}", short()),
        Vi => format!("{hour:02}:{minute:02} {}, {year}", short()),
        ZhCn => format!("{year}年{} {hour:02}:{minute:02}", short()),
        ZhTw => {
            let period = match hour {
                0..=4 => "凌晨",
                5..=7 => "清晨",
                8..=11 => "上午",
                12 => "中午",
                13..=18 => "下午",
                _ => "晚上",
            };
            format!("{year}年{} {period}{twelve}:{minute:02}", short())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{TimeZone, Utc};

    #[test]
    fn dates_match_node_intl() {
        // Generated with Node's Intl.DateTimeFormat. For each shipped locale
        // (en uses en-US) and hour 0..23, use
        // new Date(Date.UTC(2026, h % 12, h < 12 ? 3 : 24, h, h < 12 ? 7 : 59)).
        // Write the locale, then format(date) with timeZone: 'UTC' and options
        // {month:'short',day:'numeric'}, {}, {dateStyle:'medium',timeStyle:'short'},
        // separated by tabs. Each locale covers every month and time of day.
        let fixtures = include_str!("../../tests/fixtures/intl-dates.tsv");
        let mut lines = fixtures.lines();
        for locale in Locale::ALL {
            for hour in 0..24 {
                let (day, minute) = if hour < 12 { (3, 7) } else { (24, 59) };
                let month = hour % 12 + 1;
                let date = Utc.with_ymd_and_hms(2026, month, day, hour, minute, 0).unwrap();
                let expected: Vec<_> = lines.next().unwrap().split('\t').collect();
                assert_eq!(
                    [locale.as_str(), &short_in(locale, month, day), &numeric_in(locale, date), &medium_with_time_in(locale, date)],
                    expected.as_slice(),
                    "{} at {date}",
                    locale.as_str(),
                );
            }
        }
        assert!(lines.next().is_none());
    }
}
