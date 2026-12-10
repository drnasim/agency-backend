const test = require('node:test');
const assert = require('node:assert/strict');
const { parseM3u, mergeRefreshedPlaylist } = require('../utils/m3uPlaylist');

test('parses standard M3U fields and keeps categories, logos, language, and alternative sources', () => {
    const input = [
        '#EXTM3U',
        '#EXTINF:-1 tvg-id="news.one" tvg-name="News One" tvg-logo="https://img.example/logo.png" group-title="News, World" tvg-language="English",News One HD',
        'https://stream.example/one.m3u8',
        '#EXTINF:-1 tvg-id="news.one" tvg-name="News One" group-title="News, World" tvg-language="English",News One HD backup',
        'https://backup.example/one.m3u8',
        '#EXTINF:-1 tvg-name="No Category",No Category',
        'https://stream.example/uncategorized.ts'
    ].join('\n');

    const parsed = parseM3u(input, 'playlist-a');
    assert.equal(parsed.channels.length, 2);
    assert.equal(parsed.channels[0].name, 'News One HD');
    assert.equal(parsed.channels[0].logo, 'https://img.example/logo.png');
    assert.equal(parsed.channels[0].language, 'English');
    assert.equal(parsed.channels[0].sources.length, 2);
    assert.equal(parsed.categories.find(category => category.id === parsed.channels[0].categoryId).name, 'News, World');
    assert.equal(parsed.categories.find(category => category.id === parsed.channels[1].categoryId).name, 'Uncategorized');
});

test('does not merge same-name channels without a provider identifier and rejects credentialed source URLs', () => {
    const parsed = parseM3u([
        '#EXTM3U',
        '#EXTINF:-1 group-title="Sports",Channel',
        'https://one.example/channel.ts',
        '#EXTINF:-1 group-title="Sports",Channel',
        'https://two.example/channel.ts',
        '#EXTINF:-1 group-title="Sports",Private',
        'https://user:password@private.example/channel.ts'
    ].join('\n'), 'playlist-b');

    assert.equal(parsed.channels.length, 2);
    assert.notEqual(parsed.channels[0].id, parsed.channels[1].id);
    assert.equal(parsed.channels.every(channel => channel.sources.every(source => !source.url.includes('password'))), true);
});

test('keeps manual channel settings through refresh when a unique channel URL changes', () => {
    const oldPlaylist = parseM3u('#EXTM3U\n#EXTINF:-1 group-title="News",Evening News\nhttps://old.example/news.ts', 'playlist-c');
    const oldChannel = { ...oldPlaylist.channels[0], displayName: 'My News', logo: 'https://img.example/custom.png', categoryId: 'custom-news' };
    const refreshed = parseM3u('#EXTM3U\n#EXTINF:-1 group-title="News",Evening News\nhttps://new.example/news.ts', 'playlist-c');
    const merged = mergeRefreshedPlaylist({ categories: oldPlaylist.categories, channels: [oldChannel] }, refreshed);

    assert.equal(merged.channels.length, 1);
    assert.equal(merged.channels[0].id, oldChannel.id);
    assert.equal(merged.channels[0].displayName, 'My News');
    assert.equal(merged.channels[0].logo, 'https://img.example/custom.png');
    assert.equal(merged.channels[0].categoryId, 'custom-news');
    assert.equal(merged.channels[0].sources[0].url, 'https://new.example/news.ts');
    assert.equal(merged.channels[0].missingFromPlaylist, false);
});
