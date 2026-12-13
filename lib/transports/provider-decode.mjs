/** @import * as P from './provider-contracts.mjs' */
/** @import {Decoder} from '../config-contracts.mjs' */
import { configShape, configText, configList, configMap, configFlag } from '../config-decode.mjs';

const reference = configShape({sha:configText});
const github = configShape({sha:configText,default_branch:configText,commit:reference,tree:reference,object:reference});
/** @type {Decoder<P.RemoteMetadata>} */
const metadata = configShape({
  sha:configText, default_branch:configText, commit:reference, tree:reference, object:reference,
  id:configText, name:configText, mimeType:configText, md5Checksum:configText, web_url:configText,
});
const textList = configList(configText);
const manifestFields = {
  packs:textList,defaultPacks:textList,requiredPacks:textList,rules:textList,policies:textList,
};
const manifestIndex = configShape(manifestFields);
const packIndex = configShape({...manifestFields,extends:textList});

/** @param {unknown} input @returns {input is P.DriveEntry} */
function driveEntry(input) {
  return fileFields(input) && !!input.id && !!input.name && !!input.mimeType;
}
const fileFields = configShape({
  id:configText,name:configText,mimeType:configText,md5Checksum:configText,modifiedTime:configText,
});
const drivePage = configShape({files:configList(driveEntry),nextPageToken:configText});
const fileInfo = configShape({truncated:configFlag, raw_url:configText, content:configText});
const gistFields = configShape({
  files:configMap(fileInfo), history:configList(configShape({version:configText})),
  updated_at:configText, html_url:configText,
});

/** @template T @param {unknown} input @param {Decoder<T>} check @returns {T} */
function decodeResponse(input, check) {
  if (!check(input)) throw new Error('Unexpected fields in hub provider response');
  return input;
}

/**
 * @param {Response} response
 * @returns {Promise<Pick<P.RemoteMetadata,'sha'|'default_branch'|'commit'|'tree'|'object'>>}
 */
export async function readGitHub(response) {
  return decodeResponse(await response.json(),github);
}

/** @param {Response} response @returns {Promise<P.RemoteMetadata>} */
export async function readMetadata(response) {
  return decodeResponse(await response.json(),metadata);
}

/** @param {Response} response @returns {Promise<P.DriveListing>} */
export async function readDrivePage(response) {
  const page = decodeResponse(await response.json(),drivePage);
  return {...page,files:page.files ?? []};
}

/** @param {Response} response @returns {Promise<P.Gist>} */
export async function readGist(response) {
  const gist = decodeResponse(await response.json(),gistFields);
  return {...gist,files:gist.files ?? {}};
}

// Hub parents may use object form. Only pack inheritance uses a string list.
/** @param {string} text @returns {Omit<P.PackIndex,'extends'>} */
export function readManifestIndex(text) {
  return decodeResponse(JSON.parse(text),manifestIndex);
}

/** @param {string} text @returns {P.PackIndex} */
export function readPackIndex(text) {
  return decodeResponse(JSON.parse(text),packIndex);
}
