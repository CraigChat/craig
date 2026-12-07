import type { PathLike } from 'node:fs';
import fs from 'node:fs/promises';
import * as path from 'node:path';

import type { StreamType } from '@craig/types/recording';
import { source, stripIndent } from 'common-tags';
import { createWriteStream, WriteStream } from 'fs';
import he from 'he';
import zip from 'just-zip-it';

import { fileNameFromUser, FormatToCommand, getEncodeOptions, runParallelFunction } from '../../util/index.js';
import logger from '../../util/logger.js';
import {
  copyFFmpegLicense,
  DEF_TIMEOUT,
  encodeMix,
  encodeTrack,
  getNotes,
  getStreamTypes,
  noteGranule,
  recordingWrite,
  reEncodeTrack,
  SplitTrack,
  splitTracks,
  ZIP_STORE_COMPRESSED
} from '../../util/process.js';
import { procOpts } from '../../util/processOptions.js';
import { getInfoText, getRecordingInfo, readEvents } from '../../util/recording.js';
import { encodeSoundboardTrack, getSoundboardEvents, groupSoundboardEvents, soundboardEndFrame } from '../../util/soundboard.js';
import { runCommand } from '../../util/subprocess.js';
import { Job } from '../job.js';
import { backgroundTranscription } from './transcription.js';

// TODO ogg/mkv container handling (??)

export async function processRecordingJob(job: Job) {
  const { id, recFileBase, tmpDir } = job;
  const cancelSignal = job.abortController.signal;
  const streamsToClose: WriteStream[] = [];

  function addWriteStream(p: PathLike) {
    const stream = createWriteStream(p);
    streamsToClose.push(stream);
    return stream;
  }

  try {
    const { info, users } = await getRecordingInfo(recFileBase, false);
    const streamTypes = await getStreamTypes({ recFileBase, cancelSignal });
    const notes = (await getNotes({ recFileBase, cancelSignal })).map((note) => ({ ...note, position: noteGranule(note) }));
    const trackFiles: [number, string][] = [];
    const soundboardFiles: { file: string; duration: number }[] = [];
    const usedStreamTypes: StreamType[] = [];
    const pOpts = procOpts();
    const projectMode = job.options?.container === 'aupzip' || job.options?.container === 'sesxzip';
    const localProcessingMode = job.options?.format?.startsWith('wavsfx') || job.options?.format?.startsWith('powersfx');
    let splitFiles = new Map<number, SplitTrack>();

    const soundboardMode = localProcessingMode ? 'exclude' : (job.options?.soundboard ?? 'exclude');
    const events = soundboardMode !== 'exclude' ? await readEvents(recFileBase) : null;
    const soundboardEvents = events ? await getSoundboardEvents(events, cancelSignal) : [];
    const eventGranules = [...notes.map((note) => note.position), ...soundboardEvents.map((event) => event.time)];

    async function createTrack(i: number) {
      const user = users[i];
      const track = i + 1;
      const fileName = fileNameFromUser(track, user);
      if (job.options?.ignoreTracks?.includes(track)) return;

      let audioDir = tmpDir;
      job.setState({
        type: job.state.type,
        tracks: {
          ...(job.state.tracks || {}),
          [track]: { progress: 0 }
        }
      });
      if (projectMode) audioDir = path.join(tmpDir, `${job.recordingId}_data`);
      const [audioWritePath, encodeCommand] = getEncodeOptions(audioDir, fileName, job.options?.format);
      trackFiles.push([track, audioWritePath]);
      usedStreamTypes.push(streamTypes[i]);
      const splitFile = splitFiles.get(track)!;
      const success = await encodeTrack({
        ...splitFile,
        cancelSignal,
        track,
        job,
        codec: streamTypes[i],
        encodeCommand,
        audioWritePath,
        dynaudnorm: job.options?.skipDynaudnorm?.includes(track) ? false : !!job.options?.dynaudnorm
      }).finally(() => fs.rm(splitFile.file, { force: true }));

      // Reprocess unsuccessful tracks to avoid annoyance with project programs
      if ((projectMode || localProcessingMode) && !success) await reEncodeTrack({ cancelSignal, audioWritePath });

      job.setState({
        type: job.state.type,
        tracks: {
          ...(job.state.tracks || {}),
          [track]: { progress: 100, warn: !success }
        }
      });

      if (!success) job.outputData.usersWarned = [...(job.outputData.usersWarned || []), track];
    }

    job.setState(job.options?.container === 'mix' ? { type: 'processing', tracks: {} } : { type: 'encoding', tracks: {} });

    // Self-extractor prep
    switch (job.options?.format) {
      case 'wavsfx': {
        const runMeBat = addWriteStream(path.join(tmpDir, 'RunMe.bat'));
        await copyFFmpegLicense(runMeBat, '@REM   $1\r');
        await fs.copyFile('./cook/ffmpeg-wav.exe', path.join(tmpDir, 'ffmpeg.exe'));
        break;
      }
      case 'powersfx': {
        await fs.copyFile('./cook/ffmpeg-fat.exe', path.join(tmpDir, 'ffmpeg.exe'));
        break;
      }
      case 'wavsfxm':
      case 'wavsfxu': {
        let suffix = 'sh';

        if (job.options?.format === 'wavsfxm') {
          suffix = 'command';
          const ffmpegPath = path.join(tmpDir, 'ffmpeg');
          await fs.copyFile('./cook/ffmpeg-wav.macosx', ffmpegPath);
          await fs.chmod(ffmpegPath, 0x755);
        }

        const runMePath = path.join(tmpDir, `RunMe.${suffix}`);
        const runMe = addWriteStream(runMePath);
        runMe.write('#!/bin/sh\n');
        await copyFFmpegLicense(runMe, '#   $1');
        runMe.write('\ncd "$(dirname "$0")"\n\n');
        runMe.close();
        await fs.chmod(runMePath, 0x755);
        break;
      }
      case 'powersfxm': {
        await fs.copyFile('./cook/ffmpeg-fat.macosx', path.join(tmpDir, 'ffmpeg'));
        const runMePath = path.join(tmpDir, 'RunMe.command');
        await fs.copyFile('./cook/powersfx.sh', runMePath);
        await fs.chmod(runMePath, 0x755);
        break;
      }
      case 'powersfxu': {
        const runMePath = path.join(tmpDir, 'RunMe.sh');
        await fs.copyFile('./cook/powersfx.sh', runMePath);
        await fs.chmod(runMePath, 0x755);
        break;
      }
    }

    if (projectMode) await fs.mkdir(path.join(tmpDir, `${job.recordingId}_data`));

    // Split tracks over one pass
    const tracks = users.map((_, i) => i + 1).filter((track) => !job.options?.ignoreTracks?.includes(track));
    job.setState({ type: 'processing', tracks: Object.fromEntries(tracks.map((track) => [track, { progress: 0, processing: true }])) });
    // The first event becomes the origin if it's before the first data packet
    const split = await splitTracks({
      recFileBase,
      cancelSignal,
      outPrefix: path.join(tmpDir, 'split-'),
      tracks,
      eventGranule: eventGranules.length ? Math.min(...eventGranules) : undefined,
      job
    });
    splitFiles = split.tracks;

    // Shift origins of events
    for (const note of notes) note.position = Math.max(0, note.position - split.origin);
    for (const event of soundboardEvents) event.time -= split.origin;
    const soundboardFrames = Math.max(
      soundboardEndFrame(soundboardEvents),
      ...[...splitFiles.values()].map((splitFile) => Math.ceil(parseFloat(splitFile.duration) * 48000))
    );

    job.setState({ type: 'encoding', tracks: {} });

    // Write raw.dat while processing tracks
    let rawDatWrite: Promise<void> | undefined;
    if (job.options?.container !== 'mix') {
      const rawDatStream = addWriteStream(path.join(tmpDir, 'raw.dat'));
      rawDatWrite = recordingWrite({ recFileBase, cancelSignal, writeStream: rawDatStream, id, info, users });
      rawDatWrite.catch(() => {});
    }

    // Mix already has corrected ogg files
    if (job.options?.container !== 'mix') {
      await runParallelFunction({
        parallel: job.options?.parallel,
        concurrency: job.options?.concurrency,
        userCount: users.length,
        cancelSignal,
        fn: createTrack,
        // Order by largest split file first
        order: users.map((_, i) => i).sort((a, b) => (splitFiles.get(b + 1)?.size ?? 0) - (splitFiles.get(a + 1)?.size ?? 0))
      });

      // Re-sort into track order
      const byTrack = trackFiles.map((entry, i) => [entry, usedStreamTypes[i]] as const).sort(([[a]], [[b]]) => a - b);
      trackFiles.splice(0, trackFiles.length, ...byTrack.map(([entry]) => entry));
      usedStreamTypes.splice(0, usedStreamTypes.length, ...byTrack.map(([, type]) => type));

      const audioDir = projectMode ? path.join(tmpDir, `${job.recordingId}_data`) : tmpDir;
      for (const [name, groupEvents] of groupSoundboardEvents(soundboardEvents, soundboardMode === 'split')) {
        job.setState({ type: 'writing', file: name });
        const [audioWritePath, encodeCommand] = getEncodeOptions(audioDir, name, job.options?.format);
        await encodeSoundboardTrack({ events: groupEvents, frames: soundboardFrames, encodeCommand, audioWritePath, cancelSignal });
        soundboardFiles.push({ file: audioWritePath, duration: soundboardFrames / 48000 });
      }
    } else {
      // Add these ourselves
      trackFiles.splice(0, trackFiles.length, ...Array.from(splitFiles.entries()).map(([i, t]) => [i, t.file] satisfies [number, string]));
      usedStreamTypes.splice(0, trackFiles.length, ...Array.from(splitFiles.entries()).map(([i]) => streamTypes[i - 1]));
    }

    switch (job.options?.container) {
      case 'mix': {
        const tracks = zip(
          trackFiles.map(([, f]) => f),
          usedStreamTypes
        );
        let soundboardFile: string | undefined;
        if (soundboardEvents.length) {
          soundboardFile = path.join(tmpDir, 'soundboard.flac');
          job.setState({ type: 'writing', file: 'soundboard' });
          await encodeSoundboardTrack({
            events: soundboardEvents,
            frames: soundboardFrames,
            encodeCommand: FormatToCommand.flac,
            audioWritePath: soundboardFile,
            cancelSignal
          });
        }

        job.setState({ type: 'encoding', progress: 0 });
        await encodeMix({
          recFileBase,
          cancelSignal,
          tracks,
          soundboardFile,
          minDuration: soundboardEndFrame(soundboardEvents) / 48000,
          job,
          encodeCommand: FormatToCommand[job.options?.format || 'flac'],
          audioWritePath: job.outputFile
        });
        break;
      }
      case 'exe': {
        const sfxPath = path.join(process.cwd(), `./cook/${job.options?.format === 'powersfx' ? 'powersfx' : 'sfx'}.exe`);

        job.setState({ type: 'writing', file: 'info.txt' });
        const infoText = await getInfoText(job.recordingId, info, users, notes);
        await fs.writeFile(path.join(tmpDir, 'info.txt'), infoText);

        job.setState({ type: 'writing', file: 'raw.dat' });
        await rawDatWrite;

        // Zip up stuff
        job.setState({ type: 'finalizing' });
        await runCommand(`${pOpts} zip -1 -r -FI ${ZIP_STORE_COMPRESSED} - . | cat "${sfxPath}" - > ${job.outputFile}`, {
          cancelSignal,
          timeout: DEF_TIMEOUT,
          shell: true,
          cwd: tmpDir
        });
        break;
      }
      default: {
        // Create project file
        if (projectMode) await fs.writeFile(path.join(tmpDir, 'Extract before opening!.txt'), '');

        switch (job.options?.container) {
          case 'aupzip': {
            const lines = [
              '<?xml version="1.0" standalone="no" ?>',
              '<!DOCTYPE project PUBLIC "-//audacityproject-1.3.0//DTD//EN" "http://audacity.sourceforge.net/xml/audacityproject-1.3.0.dtd" >',
              `<project xmlns="http://audacity.sourceforge.net/xml/" projname="${job.recordingId}_data" version="1.3.0" audacityversion="2.2.2" rate="48000.0">`,
              ...(notes.length !== 0
                ? [
                    '\t<labeltrack name="Craig Notes" height="73" minimized="0">',
                    ...notes.map((note) => {
                      const time = (note.position / 48000).toFixed(6);
                      return `\t\t<label t="${time}" t1="${time}" title="${he
                        .encode(note.note)
                        .replace(/\\/g, '\\$1')
                        .replace(/\n/g, '\\n')
                        .replace(/\r/g, '\\r')}"/>`;
                    }),
                    '\t</labeltrack>'
                  ]
                : []),
              ...[...trackFiles.map(([, file]) => file), ...soundboardFiles.map(({ file }) => file)].map(
                (file) =>
                  `\t<import filename="${path.basename(file)}" offset="0.00000000" mute="0" solo="0" height="150" minimized="0" gain="1.0" pan="0.0"/>`
              ),
              '</project>'
            ];

            await fs.writeFile(path.join(tmpDir, `${job.recordingId}.aup`), lines.join('\n'));
            break;
          }
          case 'sesxzip': {
            // Each clip gets its own duration, with soundboard files after the voice tracks
            const projectFiles = [
              ...trackFiles.map(([track, file]) => ({ file, duration: Number(splitFiles.get(track)!.duration) })),
              ...soundboardFiles
            ];
            const absoluteDuration = Math.max(...projectFiles.map(({ duration }) => duration));
            const now = new Date().toISOString();

            const output = source`
              <?xml version="1.0" encoding="UTF-8" standalone="no" ?>
              <!DOCTYPE sesx>
              <sesx version="1.8">
                <session appBuild="13.0.0.519" appVersion="13.0" audioChannelType="stereo" bitDepth="32" duration="${Math.ceil(
                  absoluteDuration * 48000
                )}" sampleRate="48000">
                  <tracks>
                    ${projectFiles.map(({ file, duration: fileDuration }, i) => {
                      const duration = Math.ceil(fileDuration * 48000);
                      return stripIndent`
                        <audioTrack automationLaneOpenState="false" id="${i + 10001}" index="${i + 1}" select="true" visible="true">
                          <trackParameters trackHeight="53" trackHue="160" trackMinimized="false">
                            <name>${path.basename(file).split('.')[0]}</name>
                          </trackParameters>
                          <trackAudioParameters audioChannelType="stereo" automationMode="1" monitoring="false" recordArmed="false" solo="false" soloSafe="false">
                            <trackOutput outputID="10000" type="trackID"/>
                            <trackInput inputID="1"/>
                          </trackAudioParameters>
                          <audioClip name="${path.basename(
                            file
                          )}" clipAutoCrossfade="false" startPoint="0" endPoint="${duration}" fileID="${i}" hue="-1" id="0" lockedInTime="false" looped="false" offline="false" select="false" sourceInPoint="0" sourceOutPoint="${duration}" zOrder="2"/>
                        </audioTrack>
                      `;
                    })}
                    <masterTrack automationLaneOpenState="false" id="10000" index="${projectFiles.length + 1}" select="false" visible="true">
                      <trackParameters trackHeight="53" trackHue="-1" trackMinimized="false">
                        <name>Master</name>
                      </trackParameters>
                      <trackAudioParameters audioChannelType="stereo" automationMode="1" monitoring="false" recordArmed="false" solo="false" soloSafe="true">
                        <trackOutput outputID="1" type="hardwareOutput"/>
                        <trackInput inputID="-1"/>
                      </trackAudioParameters>
                    </masterTrack>
                  </tracks>
                  <sessionState ctiPosition="0" smpteStart="0">
                    <timeFormatState beatsPerBar="4" beatsPerMinute="120" customFrameRate="12" linkToDefaultTimeSettings="true" noteLength="4" subdivisions="16" timeCodeDropFrame="false" timeCodeFrameRate="30" timeCodeNTSC="false" timeFormat="timeFormatDecimal"/>
                    <mixingOptionState defaultPanModeLogarithmic="false" panPower="-3" playOverlappingClips="false"/>
                  </sessionState>
                  <xmpMetadata>
                    <![CDATA[
                      <?xpacket id="W5M0MpCehiHzreSzNTczkc9d"?>
                        <x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 5.6-c148 79.164036, 2019/08/13-01:06:57        ">
                          <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
                            <rdf:Description rdf:about=""
                                  xmlns:xmp="http://ns.adobe.com/xap/1.0/"
                                  xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"
                                  xmlns:stEvt="http://ns.adobe.com/xap/1.0/sType/ResourceEvent#"
                                  xmlns:dc="http://purl.org/dc/elements/1.1/"
                                  xmlns:xmpDM="http://ns.adobe.com/xmp/1.0/DynamicMedia/">
                              <xmp:CreatorTool>Craig (craig.chat)</xmp:CreatorTool>
                              <xmp:CreateDate>${now}</xmp:CreateDate>
                              <xmp:MetadataDate>${now}</xmp:MetadataDate>
                              <xmp:ModifyDate>${now}</xmp:ModifyDate>
                              <dc:format>application/xml</dc:format>
                              <xmpDM:Tracks>
                                <rdf:Bag>
                                  <rdf:li rdf:parseType="Resource">
                                    <xmpDM:trackName>Craig Notes</xmpDM:trackName>
                                    <xmpDM:trackType>Cue</xmpDM:trackType>
                                    <xmpDM:frameRate>f48000</xmpDM:frameRate>
                                    <xmpDM:markers>
                                      <rdf:Seq>
                                        ${notes.map(
                                          (note) => source`
                                            <rdf:li rdf:parseType="Resource">
                                              <xmpDM:startTime>${note.position}</xmpDM:startTime>
                                              <xmpDM:name>${he.encode(note.note)}</xmpDM:name>
                                            </rdf:li>
                                          `
                                        )}
                                      </rdf:Seq>
                                    </xmpDM:markers>
                                  </rdf:li>
                                </rdf:Bag>
                              </xmpDM:Tracks>
                            </rdf:Description>
                          </rdf:RDF>
                        </x:xmpmeta>
                      <?xpacket end="w"?>
                    ]]>
                  </xmpMetadata>
                </session>

                <files>
                  ${projectFiles.map(({ file }, i) => `<file id="${i}" relativePath="${job.recordingId}_data/${path.basename(file)}"/>`)}
                </files>
              </sesx>
            `;

            await fs.writeFile(path.join(tmpDir, `${job.recordingId}.sesx`), output);
            break;
          }
        }

        if (job.options?.includeTranscription && trackFiles.length > 0) {
          try {
            const dataStat = await fs.stat(`${recFileBase}.data`);
            const transcription = await backgroundTranscription(job, trackFiles, users, dataStat.size, split.originShift);
            await fs.writeFile(path.join(tmpDir, `transcription.${job.options?.includeTranscription ?? 'vtt'}`), transcription);
          } catch (e) {
            logger.warn(`Job ${job.id} failed to include transcription, moving on...`, e);
          }
        }

        job.setState({ type: 'writing', file: 'info.txt' });
        const infoText = await getInfoText(job.recordingId, info, users, notes);
        await fs.writeFile(path.join(tmpDir, 'info.txt'), infoText);

        job.setState({ type: 'writing', file: 'raw.dat' });
        await rawDatWrite;

        // Zip up stuff
        job.setState({ type: 'finalizing' });
        await runCommand(`${pOpts} zip -1 -rFI ${ZIP_STORE_COMPRESSED} ${job.outputFile} .`, { cancelSignal, timeout: DEF_TIMEOUT, cwd: tmpDir });
        break;
      }
    }
  } finally {
    // Ensure all file streams are properly closed
    for (const stream of streamsToClose) stream.end();
  }
}
