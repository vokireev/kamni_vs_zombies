"""Rebuild Kino scripts in the pinned game's fastfile and update its manifest."""

import hashlib
import json
import shutil
import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent
KINO = ROOT / "web/kino"
FASTFILE = "zone/Common/common_zombie_patch.ff"
ORIGINAL = "3311182f5cb9af07d69d628b8223ab43e47992e4951b46e761d4f0152f33787e"
FIRST = 'GetDvarInt("kino_local_coop") && IsDefined(self.initialized) && !self.initialized'


def once(text, old, new):
    if text.count(old) != 1:
        raise ValueError(f"Missing or ambiguous anchor: {old!r}")
    return text.replace(old, new, 1)


def patch_callback(text):
    text = once(text, "if( level.otherPlayersSpectate )",
                f"fresh = {FIRST};\n\tif( level.otherPlayersSpectate && !fresh )")
    text = once(text, "\tsynchronize_players(); ", "\tsynchronize_players();\n\tfresh = " + FIRST + ";")
    text = once(text, "if( IsDefined( level.custom_spawnPlayer ) )",
                "if( IsDefined( level.custom_spawnPlayer ) && !fresh )")
    text = once(text, "\twait_for_first_player(); ",
                "\twait_for_first_player();\n\tif (fresh)\n\t\tself maps\\_zombiemode::kino_spawn();")
    return text


HELPERS = '''
kino_score_bracket(count)
{
    if (count > 4)
        return 4;
    return count;
}

kino_watch_intro()
{
    level waittill("fade_in_complete");
    level.kino_intro_finished = true;
}

kino_lobby_wait()
{
    while (GetDvarInt("kino_lobby_wait") || (GetDvarInt("kino_dedicated") &&
           GetNumConnectedPlayers() < GetDvarInt("kino_dedicated_target")))
        wait(0.1);
    if (GetDvarInt("kino_dedicated"))
        SetDvar("kino_dedicated_phase", "2");
}

kino_choose(points, player)
{
    offsets = [];
    offsets[0] = (0,0,0);
    offsets[1] = (64,0,0);
    offsets[2] = (-64,0,0);
    offsets[3] = (0,64,0);
    offsets[4] = (0,-64,0);
    probe = Spawn("script_model", (0,0,0));
    for (o=0; o<offsets.size; o++)
    {
        for (k=0; k<points.size; k++)
        {
            index = (player GetEntityNumber() + k) % points.size;
            point = points[index];
            probe.origin = point.origin + offsets[o];
            probe placeSpawnpoint();
            pos = probe.origin;
            clear = true;
            others = get_players();
            for (j=0; j<others.size; j++)
            {
                other = others[j];
                if (other != player && IsDefined(other.sessionstate) && other.sessionstate == "playing" && DistanceSquared(other.origin, pos) < 2304)
                    clear = false;
            }
            if (clear && (o == 0 || playerpositionvalid(pos)))
            {
                result = SpawnStruct();
                result.origin = pos;
                result.angles = point.angles;
                probe Delete();
                return result;
            }
        }
    }
    probe Delete();
    return undefined;
}

kino_spawn()
{
    points = getstructarray("initial_spawn_points", "targetname");
    point = kino_choose(points, self);
    while (!IsDefined(point))
    {
        wait(0.2);
        point = kino_choose(points, self);
    }
    self SetOrigin(point.origin);
    self SetPlayerAngles(point.angles);
    self.spectator_respawn = point;
    if (IsDefined(level.kino_initial_points))
    {
        self.score = level.kino_initial_points;
        self.score_total = self.score;
        self.old_score = self.score;
    }
    println("KINO_FIRST_SPAWN client=", self GetEntityNumber(), " position=", point.origin);
}
'''


def patch_zombies(text):
    text = once(text, 'main()\n{\n', 'main()\n{\n' + """
    if (GetDvarInt("kino_dedicated"))
    {
        SetDvar("kino_lobby_wait", "1");
        SetDvar("kino_dedicated_phase", "1");
    }
""")
    # The table has no 5p row. Use the retail four-player settings when the fifth slot is occupied.
    for prefix in ("zombie_score_start_", "zombie_team_score_start_"):
        original = f'("{prefix}"+players.size+"p")'
        adjusted = f'("{prefix}"+kino_score_bracket(players.size)+"p")'
        if original not in text:
            raise ValueError(f"Missing score table lookup for {prefix}")
        text = text.replace(original, adjusted)
    text = once(text, '\tlevel thread [[level.Player_Spawn_func]]();',
                '\tif (GetDvarInt("kino_local_coop"))\n\t\tlevel thread kino_watch_intro();\n\tlevel thread [[level.Player_Spawn_func]]();')
    text = once(text, 'post_all_players_connected()\n{\n\tflag_wait( "all_players_connected" ); ',
                'post_all_players_connected()\n{\n\tflag_wait( "all_players_connected" );\n\tkino_lobby_wait();')
    text = once(text, 'coop_player_spawn_placement()\n{', 'coop_player_spawn_placement()\n{\n\tif (GetDvarInt("kino_local_coop"))\n\t\treturn;')
    text = once(text, '\tfor ( p=0; p<players.size; p++ )\n\t{\n\t\tplayers[p].score = points;',
                '\tlevel.kino_initial_points = points;\n\tfor ( p=0; p<players.size; p++ )\n\t{\n\t\tplayers[p].score = points;')
    text = once(text, 'self freezecontrols( true ); // first spawn only, intro_black_screen will pull them out of it',
                'if (!is_true(level.kino_intro_finished))\n\t\t\t\t\tself freezecontrols(true);')
    anchor = 'spawn_array = getstructarray( spawn_points[closest_group].target, "targetname" );'
    text = once(text, anchor, anchor + '''
            if (GetDvarInt("kino_local_coop") && revivee GetEntityNumber() >= 4)
            {
                point = kino_choose(spawn_array, revivee);
                if (IsDefined(point))
                    return point.origin;
            }''')
    anchor = '\t\tlevel notify( "start_of_round" );'
    text = once(text, anchor, '\t\tif (GetDvarInt("kino_dedicated")) SetDvar("kino_dedicated_phase", level.round_number + 2);\n'
                '\t\tprintln("KINO_ROUND round=", level.round_number, " players=", players.size);\n' + anchor)
    anchor = '\tself.revive_hud setText( &"ZOMBIE_REVIVING_SOLO", self );'
    text = once(text, anchor,
                '\tself.revive_hud.color = maps\\_laststand::kino_revive_player_color(self);\n' + anchor)
    return text + HELPERS


def patch_zombie_perks(text):
    # A dedicated Kino room may launch with one player while the relay is empty;
    # the solo flag is latched here and would persist after the other guests join.
    return once(text, 'if ( players.size == 1 )\n\t\t{\n\t\t\tsolo = true;',
                'if ( players.size == 1 && !GetDvarInt("kino_dedicated") )\n\t\t{\n\t\t\tsolo = true;')



def patch_loadout(text):
    # Kino uses _loadout::give_model instead of the level override. Reuse
    # Dempsey for the fifth entity without modifying the actual client slot.
    anchor = ('\t\telse if( IsSubStr( level.script, "zombie_theater" ) )\n'
              '\t\t{\n'
              '\t\t\tif( IsDefined( self.zm_random_char ) )\n'
              '\t\t\t{\n'
              '\t\t\t\tentity_num = self.zm_random_char;\n'
              '\t\t\t}\n')
    replacement = anchor + ('\t\t\tif (GetDvarInt("kino_local_coop") && entity_num >= 4)\n'
                            '\t\t\t\tentity_num = 0;\n')
    return once(text, anchor, replacement)


def patch_zombie_load(text):
    # Ask Kino's model override for slot zero's character for the fifth slot,
    # without changing the player's actual entity number.
    anchor = '\t\t\tself [[ level.zombiemode_give_player_model_override ]]( self GetEntityNumber() );'
    replacement = ('\t\t\tmodel_slot = self GetEntityNumber();\n'
                   '\t\t\tif (GetDvarInt("kino_local_coop") && model_slot >= 4)\n'
                   '\t\t\t\tmodel_slot = 0;\n'
                   '\t\t\tself [[ level.zombiemode_give_player_model_override ]]( model_slot );')
    text = once(text, anchor, replacement)
    anchor = '\t\t[[ level.zombiemode_player_set_viewmodel_override ]]( self.entity_num );'
    replacement = ('\t\tmodel_slot = self.entity_num;\n'
                   '\t\tif (GetDvarInt("kino_local_coop") && model_slot >= 4)\n'
                   '\t\t\tmodel_slot = 0;\n'
                   '\t\t[[ level.zombiemode_player_set_viewmodel_override ]]( model_slot );')
    text = once(text, anchor, replacement)
    anchor = '\t\tswitch( self.entity_num ) // These models are precached in zombie_theater.gsc and stored in zombie_theater.csv'
    replacement = ('\t\tmodel_slot = self.entity_num;\n'
                   '\t\tif (GetDvarInt("kino_local_coop") && model_slot >= 4)\n'
                   '\t\t\tmodel_slot = 0;\n'
                   '\t\tswitch( model_slot ) // Existing Kino viewmodels')
    return once(text, anchor, replacement)


def patch_laststand(text):
    # The downed-player label reuses each recipient's HUD element. Retint
    # each referenced player using the host's lobby-seat mapping; retain
    # the existing fade/alpha behavior.
    text = once(
        text,
        '\trevive_hud_show();\n\tself.revive_hud setText( &"GAME_PLAYER_NEEDS_TO_BE_REVIVED", playerToRevive );',
        '\trevive_hud_show();\n'
        '\tself.revive_hud.color = maps\\_laststand::kino_revive_player_color(playerToRevive);\n'
        '\tself.revive_hud setText( &"GAME_PLAYER_NEEDS_TO_BE_REVIVED", playerToRevive );',
    )
    anchor = '\tplayerBeingRevived.revive_hud setText( &"GAME_PLAYER_IS_REVIVING_YOU", self );'
    text = once(text, anchor,
                '\tplayerBeingRevived.revive_hud.color = maps\\_laststand::kino_revive_player_color(self);\n' + anchor)
    anchor = '\tself.reviveTextHud setText( &"GAME_REVIVING" );'
    text = once(text, anchor,
                '\tself.reviveTextHud.color = maps\\_laststand::kino_revive_player_color(playerBeingRevived);\n' + anchor)
    return text + '''

kino_revive_player_color(player)
{
    if (!IsDefined(player))
        return (1.0, 1.0, 1.0);
    slot = player GetEntityNumber();
    seat = GetDvarInt("kcl" + slot);
    switch (seat)
    {
        case 1: return (0.949020, 0.937255, 0.913725);
        case 2: return (0.352941, 0.658824, 1.000000);
        case 3: return (0.956863, 0.772549, 0.258824);
        case 4: return (0.388235, 0.831373, 0.443137);
        case 5: return (0.741176, 0.533333, 0.929412);
    }
    return (1.0, 1.0, 1.0);
}
'''


def replace_asset(raw, path, patcher):
    marker = path.encode() + b"\0"
    assert raw.count(marker) == 1
    offset = raw.index(marker) + len(marker)
    size, space = struct.unpack_from("<II", raw, offset)
    data = zlib.decompress(raw[offset + 8:offset + 8 + space])
    assert len(data) == size and data.endswith(b"\0")
    source = data[:-1].decode("latin1").replace("\r\n", "\n")
    changed = patcher(source)
    # Keep line breaks and the terminating NUL, dropping whole comment lines to
    # stay within the allocation fixed by the fastfile's serialized offsets.
    changed = "\n".join("" if s.lstrip().startswith("//") else s for s in changed.split("\n"))
    new = changed.encode("latin1") + b"\0"
    compressed = zlib.compress(new, 9)
    if len(compressed) > space:
        raise ValueError(f"{path}: {len(compressed)} bytes for {space}-byte allocation")
    raw[offset + 8:offset + 8 + space] = compressed.ljust(space, b"\0")
    struct.pack_into("<I", raw, offset, len(new))
    assert zlib.decompress(raw[offset + 8:offset + 8 + space]) == new


def main():
    target = KINO / "pack" / FASTFILE
    backup = ROOT / "original" / target.name
    if not backup.exists():
        assert hashlib.sha256(target.read_bytes()).hexdigest() == ORIGINAL
        backup.parent.mkdir(exist_ok=True)
        shutil.copyfile(target, backup)
    old = backup.read_bytes()
    assert hashlib.sha256(old).hexdigest() == ORIGINAL
    raw = bytearray(zlib.decompress(old[12:]))
    for name, patcher in (
        ("maps/_callbackglobal.gsc", patch_callback),
        ("maps/_zombiemode.gsc", patch_zombies),
        ("maps/_zombiemode_perks.gsc", patch_zombie_perks),
        ("maps/_zombiemode_load.gsc", patch_zombie_load),
        ("maps/_loadout.gsc", patch_loadout),
        ("maps/_laststand.gsc", patch_laststand),
    ):
        replace_asset(raw, name, patcher)
    ff = old[:12] + zlib.compress(raw, 9)
    ff += bytes(-len(ff) % 64)
    target.write_bytes(ff)
    manifest = KINO / "manifest.json"
    m = json.loads(manifest.read_text())
    asset = next(x for x in m["files"] if x["path"] == FASTFILE)
    delta = len(ff) - asset["size"]
    asset.update(size=len(ff), sha256=hashlib.sha256(ff).hexdigest())
    m["class_bytes"][asset["class"]] += delta
    m["total_bytes"] += delta
    m["version"] = hashlib.sha256(json.dumps(m["files"], sort_keys=True).encode()).hexdigest()
    manifest.write_text(json.dumps(m, indent=1) + "\n")
    print("Built", m["version"], asset["size"], asset["sha256"])


if __name__ == "__main__":
    main()
